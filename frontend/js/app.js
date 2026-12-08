(function () {
  "use strict";

  const STORAGE_TOKEN = "aurum_token";
  const STORAGE_USER = "aurum_user";
  const STORAGE_RECOVERY_BANNER = "aurum_recovery_banner_pending";

  const state = {
    token: null,
    user: null,
    blockedIds: new Set(),
    onlineIds: new Set(),
    ws: null,
    wsReconnectDelay: 1000,
    wsHeartbeat: null,
    wsListeners: [],
    unreadNotifications: 0,
    unreadMessages: 0,
    activeDmPeerId: null,
    notifications: [],
  };

  // -------------------------------------------------------------------------
  // Utilities: Storage, Fetch, Escaping, Time, Toast, Modals, Compression
  // -------------------------------------------------------------------------
  function getToken() {
    try {
      return localStorage.getItem(STORAGE_TOKEN);
    } catch (_e) {
      return null;
    }
  }

  function saveSession(token, user) {
    state.token = token;
    state.user = user;
    try {
      localStorage.setItem(STORAGE_TOKEN, token);
      localStorage.setItem(STORAGE_USER, JSON.stringify(user));
    } catch (_e) {}
  }

  function clearSession() {
    state.token = null;
    state.user = null;
    try {
      localStorage.removeItem(STORAGE_TOKEN);
      localStorage.removeItem(STORAGE_USER);
      localStorage.removeItem(STORAGE_RECOVERY_BANNER);
    } catch (_e) {}
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatTime(isoStr) {
    if (!isoStr) return "";
    const date = new Date(isoStr);
    if (Number.isNaN(date.getTime())) return "";
    const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
    if (diffSec < 10) return "just now";
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  async function apiFetch(path, options = {}) {
    const headers = Object.assign({}, options.headers || {});
    if (state.token) {
      headers["Authorization"] = `Bearer ${state.token}`;
    }
    if (options.body && !(options.body instanceof FormData) && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const resp = await fetch(path, Object.assign({}, options, { headers }));
    let data = null;
    const contentType = resp.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      data = await resp.json();
    } else {
      const txt = await resp.text();
      data = { detail: txt };
    }

    if (resp.status === 401 && document.body.dataset.page !== "entry") {
      clearSession();
      window.location.href = "/index.html";
      throw new Error(data.detail || "Session expired");
    }

    if (!resp.ok) {
      throw new Error((data && data.detail) || `Request failed (${resp.status})`);
    }
    return data;
  }

  function showToast(message, type = "info") {
    const stack = document.getElementById("toast-stack");
    if (!stack) return;
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.25s ease";
      setTimeout(() => el.remove(), 260);
    }, 3600);
  }

  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(t("copied"), "success");
    } catch (_e) {
      const tmp = document.createElement("textarea");
      tmp.value = text;
      document.body.appendChild(tmp);
      tmp.select();
      document.execCommand("copy");
      tmp.remove();
      showToast(t("copied"), "success");
    }
  }

  function attachEmoji(trigger, input, picker) {
    if (window.AurumEmoji && trigger && input) {
      window.AurumEmoji.attach(trigger, input, picker || null);
    }
  }

  function showConfirmModal(title, body) {
    const modal = document.getElementById("confirm-modal");
    const titleEl = document.getElementById("confirm-modal-title");
    const bodyEl = document.getElementById("confirm-modal-body");
    const cancelBtn = document.getElementById("confirm-cancel-btn");
    const okBtn = document.getElementById("confirm-ok-btn");
    if (!modal) return Promise.resolve(true);

    titleEl.textContent = title;
    bodyEl.textContent = body;
    modal.classList.remove("hidden");

    return new Promise((resolve) => {
      const cleanup = (result) => {
        modal.classList.add("hidden");
        cancelBtn.removeEventListener("click", onCancel);
        okBtn.removeEventListener("click", onOk);
        resolve(result);
      };
      const onCancel = () => cleanup(false);
      const onOk = () => cleanup(true);
      cancelBtn.addEventListener("click", onCancel);
      okBtn.addEventListener("click", onOk);
    });
  }

  function initLightbox() {
    const modal = document.getElementById("lightbox-modal");
    if (!modal) return;
    modal.addEventListener("click", () => {
      modal.classList.add("hidden");
    });
  }

  function openLightbox(url) {
    const modal = document.getElementById("lightbox-modal");
    const img = document.getElementById("lightbox-img");
    if (!modal || !img || !url) return;
    img.src = url;
    modal.classList.remove("hidden");
  }

  // Client-side Canvas Compression to WebP (with JPEG fallback)
  function compressImage(file, maxDimension = 1280, quality = 0.82) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        let { width, height } = img;
        if (width > maxDimension || height > maxDimension) {
          if (width >= height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, width);
        canvas.height = Math.max(1, height);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

        canvas.toBlob(
          (webpBlob) => {
            if (webpBlob && webpBlob.type === "image/webp") {
              resolve({
                blob: webpBlob,
                filename: "image.webp",
                originalSize: file.size,
                compressedSize: webpBlob.size,
                previewUrl: URL.createObjectURL(webpBlob),
              });
            } else {
              canvas.toBlob(
                (jpegBlob) => {
                  if (!jpegBlob) {
                    reject(new Error("Image compression failed"));
                    return;
                  }
                  resolve({
                    blob: jpegBlob,
                    filename: "image.jpg",
                    originalSize: file.size,
                    compressedSize: jpegBlob.size,
                    previewUrl: URL.createObjectURL(jpegBlob),
                  });
                },
                "image/jpeg",
                0.84
              );
            }
          },
          "image/webp",
          quality
        );
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Could not read selected image file."));
      };
      img.src = url;
    });
  }

  async function uploadCompressedImage(file, maxDimension = 1280) {
    const compressed = await compressImage(file, maxDimension);
    const form = new FormData();
    form.append("file", compressed.blob, compressed.filename);
    const res = await apiFetch("/api/upload", { method: "POST", body: form });
    URL.revokeObjectURL(compressed.previewUrl);
    return {
      url: res.url,
      originalSize: compressed.originalSize,
      compressedSize: compressed.compressedSize,
    };
  }

  function isUserOnline(userObj) {
    if (!userObj) return false;
    if (state.onlineIds.has(userObj.id)) return true;
    return Boolean(userObj.online);
  }

  function avatarHtml(user, size = "", showOnlineDot = true) {
    const sizeClass = size ? `avatar-${size}` : "";
    if (user && user.is_anonymous) {
      return `<div class="avatar-wrap"><div class="avatar ${sizeClass} avatar-anonymous" title="Anonymous Member">🕵️</div></div>`;
    }
    const initial = user && user.nickname ? escapeHtml(user.nickname.charAt(0).toUpperCase()) : "?";
    const imgPart =
      user && user.avatar_url
        ? `<img class="avatar ${sizeClass}" src="${escapeHtml(user.avatar_url)}" alt="${escapeHtml(user.nickname)}" />`
        : `<div class="avatar ${sizeClass}">${initial}</div>`;
    const online = showOnlineDot && user && isUserOnline(user);
    const dot = showOnlineDot
      ? `<span class="online-dot ${online ? "" : "hidden"}" data-online-uid="${user ? user.id : ""}"></span>`
      : "";
    return `<div class="avatar-wrap">${imgPart}${dot}</div>`;
  }

  function rankBadgeHtml(user) {
    if (!user || user.is_anonymous || !user.rank) return "";
    const tier = user.rank.tier || "newcomer";
    const label = user.rank.label || "Newcomer";
    const score = Number(user.rank.score || 0);
    const icons = {
      "golden-circle": "👑",
      "active-voice": "⚡",
      newcomer: "✦",
    };
    const icon = icons[tier] || "✦";
    return `<span class="rank-badge rank-${escapeHtml(tier)}" title="${score} posts &amp; comments">${icon} ${escapeHtml(label)}</span>`;
  }

  function extractYouTubeIds(text) {
    if (!text) return [];
    const urlMatches = String(text).match(/https?:\/\/[^\s<>"']+/gi) || [];
    const seen = new Set();
    const ids = [];
    for (const rawUrl of urlMatches) {
      const cleanUrl = rawUrl.replace(/[.,!?;:)\]]+$/, "");
      try {
        const parsed = new URL(cleanUrl);
        const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
        let videoId = "";
        if (host === "youtu.be") {
          videoId = parsed.pathname.split("/").filter(Boolean)[0] || "";
        } else if (
          host === "youtube.com" ||
          host === "m.youtube.com" ||
          host === "music.youtube.com" ||
          host === "youtube-nocookie.com"
        ) {
          if (parsed.pathname === "/watch") {
            videoId = parsed.searchParams.get("v") || "";
          } else {
            const parts = parsed.pathname.split("/").filter(Boolean);
            if (parts.length >= 2 && ["shorts", "embed", "live", "v"].includes(parts[0])) {
              videoId = parts[1];
            }
          }
        }
        if (/^[a-zA-Z0-9_-]{11}$/.test(videoId) && !seen.has(videoId)) {
          seen.add(videoId);
          ids.push(videoId);
          if (ids.length >= 3) break;
        }
      } catch (_e) {}
    }
    return ids;
  }

  function formatPostTextHtml(text) {
    if (!text) return "";
    const str = String(text);
    const urlRegex = /(https?:\/\/[^\s<>"']+)/gi;
    let out = "";
    let lastIdx = 0;
    let match;
    while ((match = urlRegex.exec(str)) !== null) {
      if (match.index > lastIdx) {
        out += escapeHtml(str.slice(lastIdx, match.index));
      }
      const rawUrl = match[0];
      const trimmed = rawUrl.replace(/[.,!?;:)\]]+$/, "");
      const trailing = rawUrl.slice(trimmed.length);
      out += `<a href="${escapeHtml(trimmed)}" target="_blank" rel="noopener noreferrer">${escapeHtml(trimmed)}</a>${escapeHtml(trailing)}`;
      lastIdx = urlRegex.lastIndex;
    }
    if (lastIdx < str.length) {
      out += escapeHtml(str.slice(lastIdx));
    }
    return out;
  }

  function renderYouTubeEmbedsHtml(text) {
    const ids = extractYouTubeIds(text);
    if (!ids.length) return "";
    return ids
      .map(
        (id) => `
          <div class="youtube-embed-wrap">
            <iframe
              src="https://www.youtube.com/embed/${escapeHtml(id)}"
              title="YouTube video player"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
              allowfullscreen
              loading="lazy"
            ></iframe>
          </div>
        `
      )
      .join("");
  }

  function formatAudioTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
    const total = Math.floor(seconds);
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
  }

  function renderAudioPlayerHtml(audioUrl) {
    if (!audioUrl) return "";
    return `
      <div class="aurum-audio-player" data-audio-player>
        <audio preload="metadata" src="${escapeHtml(audioUrl)}"></audio>
        <button type="button" class="audio-play-btn" aria-label="Play voice note">▶</button>
        <div class="audio-track-wrap">
          <div class="audio-track" role="slider" aria-label="Audio progress">
            <div class="audio-progress"></div>
          </div>
          <div class="audio-meta-row">
            <span class="audio-badge">🎤 Voice Note</span>
            <span class="audio-time">0:00</span>
          </div>
        </div>
      </div>
    `;
  }

  function initAudioPlayers(root) {
    if (!root) return;
    root.querySelectorAll("[data-audio-player]").forEach((player) => {
      if (player.dataset.bound === "1") return;
      player.dataset.bound = "1";
      const audio = player.querySelector("audio");
      const playBtn = player.querySelector(".audio-play-btn");
      const track = player.querySelector(".audio-track");
      const progress = player.querySelector(".audio-progress");
      const timeEl = player.querySelector(".audio-time");
      if (!audio || !playBtn || !track || !progress || !timeEl) return;

      const updateDisplay = () => {
        const cur = audio.currentTime || 0;
        const dur = audio.duration;
        if (Number.isFinite(dur) && dur > 0) {
          progress.style.width = `${Math.min(100, (cur / dur) * 100)}%`;
          timeEl.textContent = `${formatAudioTime(cur)} / ${formatAudioTime(dur)}`;
        } else {
          timeEl.textContent = formatAudioTime(cur);
        }
      };

      audio.addEventListener("loadedmetadata", updateDisplay);
      audio.addEventListener("durationchange", updateDisplay);
      audio.addEventListener("timeupdate", updateDisplay);
      audio.addEventListener("ended", () => {
        playBtn.textContent = "▶";
        progress.style.width = "0%";
        audio.currentTime = 0;
        updateDisplay();
      });

      playBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (audio.paused) {
          document.querySelectorAll("[data-audio-player] audio").forEach((other) => {
            if (other !== audio && !other.paused) {
              other.pause();
              const ob = other.closest("[data-audio-player]")?.querySelector(".audio-play-btn");
              if (ob) ob.textContent = "▶";
            }
          });
          audio.play().catch(() => {});
          playBtn.textContent = "⏸";
        } else {
          audio.pause();
          playBtn.textContent = "▶";
        }
      });

      track.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
        const rect = track.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        audio.currentTime = ratio * audio.duration;
        updateDisplay();
      });
    });
  }

  function renderReplyQuoteHtml(replyTo) {
    if (!replyTo) return "";
    const senderName = replyTo.nickname || "Member";
    let snippet = replyTo.content || "";
    if (!snippet) {
      if (replyTo.has_audio) snippet = "🎤 Voice Note";
      else if (replyTo.has_image) snippet = "📷 Photo";
      else snippet = "Message";
    }
    return `
      <div class="msg-quote-block" data-jump-msg="${replyTo.id || ""}">
        <div class="msg-quote-sender">↩ ${escapeHtml(senderName)}</div>
        <div class="msg-quote-text">${escapeHtml(snippet)}</div>
      </div>
    `;
  }

  function createVoiceRecorderController(opts) {
    const {
      voiceBtn,
      recordingBar,
      timerEl,
      sendBtn,
      cancelBtn,
      canRecord,
      onAudioUploaded,
    } = opts;
    let mediaRecorder = null;
    let mediaStream = null;
    let chunks = [];
    let timerInterval = null;
    let startedAt = 0;
    let shouldSend = false;

    function stopTracks() {
      if (mediaStream) {
        mediaStream.getTracks().forEach((track) => track.stop());
        mediaStream = null;
      }
      if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
      }
      if (recordingBar) recordingBar.classList.add("hidden");
      if (voiceBtn) voiceBtn.classList.remove("active");
    }

    function cancel() {
      shouldSend = false;
      if (mediaRecorder && mediaRecorder.state === "recording") {
        try {
          mediaRecorder.stop();
        } catch (_e) {}
      } else {
        stopTracks();
      }
    }

    async function start() {
      if (canRecord && !canRecord()) return;
      if (mediaRecorder && mediaRecorder.state === "recording") {
        shouldSend = true;
        mediaRecorder.stop();
        return;
      }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
        showToast("Voice recording is not supported in this browser.", "error");
        return;
      }
      try {
        mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (_err) {
        showToast("Microphone access was denied.", "error");
        return;
      }

      const preferredTypes = [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/ogg;codecs=opus",
        "audio/mp4",
      ];
      const mimeType = preferredTypes.find((mt) => MediaRecorder.isTypeSupported(mt)) || "";
      chunks = [];
      shouldSend = false;
      mediaRecorder = mimeType
        ? new MediaRecorder(mediaStream, { mimeType })
        : new MediaRecorder(mediaStream);

      mediaRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };

      mediaRecorder.onstop = async () => {
        const finalType = (mediaRecorder && mediaRecorder.mimeType) || mimeType || "audio/webm";
        const capturedChunks = chunks.slice();
        const sendNow = shouldSend;
        shouldSend = false;
        stopTracks();
        mediaRecorder = null;

        if (!sendNow || !capturedChunks.length) return;
        const ext = finalType.includes("ogg")
          ? "ogg"
          : finalType.includes("mp4") || finalType.includes("m4a")
          ? "m4a"
          : "webm";
        const blob = new Blob(capturedChunks, { type: finalType });
        const form = new FormData();
        form.append("file", blob, `voice-note.${ext}`);
        try {
          if (voiceBtn) voiceBtn.disabled = true;
          const uploaded = await apiFetch("/api/upload", { method: "POST", body: form });
          await onAudioUploaded(uploaded.url);
        } catch (err) {
          showToast(err.message || "Voice upload failed.", "error");
        } finally {
          if (voiceBtn) voiceBtn.disabled = false;
        }
      };

      startedAt = Date.now();
      if (timerEl) timerEl.textContent = "0:00";
      if (recordingBar) recordingBar.classList.remove("hidden");
      if (voiceBtn) voiceBtn.classList.add("active");
      mediaRecorder.start(250);

      timerInterval = setInterval(() => {
        const elapsed = (Date.now() - startedAt) / 1000;
        if (timerEl) timerEl.textContent = formatAudioTime(elapsed);
        if (elapsed >= 120 && mediaRecorder && mediaRecorder.state === "recording") {
          shouldSend = true;
          mediaRecorder.stop();
        }
      }, 300);
    }

    if (voiceBtn) voiceBtn.addEventListener("click", start);
    if (sendBtn) {
      sendBtn.addEventListener("click", () => {
        if (mediaRecorder && mediaRecorder.state === "recording") {
          shouldSend = true;
          mediaRecorder.stop();
        }
      });
    }
    if (cancelBtn) cancelBtn.addEventListener("click", cancel);

    return { cancel };
  }

  function updateOnlineDotsInDom(userId, online) {
    document.querySelectorAll(`[data-online-uid="${userId}"]`).forEach((dot) => {
      dot.classList.toggle("hidden", !online);
    });
  }

  // -------------------------------------------------------------------------
  // WebSocket & Shared Authenticated Shell
  // -------------------------------------------------------------------------
  function onWsEvent(handler) {
    state.wsListeners.push(handler);
  }

  function sendWs(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  function connectWebSocket() {
    if (!state.token) return;
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${window.location.host}/ws?token=${encodeURIComponent(state.token)}`;
    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    ws.onopen = () => {
      state.wsReconnectDelay = 1000;
      if (state.wsHeartbeat) clearInterval(state.wsHeartbeat);
      state.wsHeartbeat = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ping" }));
        }
      }, 25000);
    };

    ws.onmessage = (event) => {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch (_e) {
        return;
      }

      if (data.type === "connected" && Array.isArray(data.online_user_ids)) {
        state.onlineIds = new Set(data.online_user_ids);
        state.onlineIds.forEach((uid) => updateOnlineDotsInDom(uid, true));
      } else if (data.type === "user_status") {
        if (data.online) state.onlineIds.add(data.user_id);
        else state.onlineIds.delete(data.user_id);
        updateOnlineDotsInDom(data.user_id, Boolean(data.online));
      } else if (data.type === "notification") {
        state.unreadNotifications = data.unread_count ?? state.unreadNotifications + 1;
        updateBadgeCounters();
        if (data.notification) {
          state.notifications.unshift(data.notification);
          renderNotificationsList();
          showToast(data.notification.message, "info");
        }
      } else if (data.type === "new_dm") {
        const msg = data.message;
        if (msg && state.user && msg.receiver_id === state.user.id) {
          if (state.activeDmPeerId !== msg.sender_id) {
            state.unreadMessages += 1;
            updateBadgeCounters();
          }
        }
      } else if (data.type === "block_updated") {
        if (data.blocked) state.blockedIds.add(data.blocked_user_id);
        else state.blockedIds.delete(data.blocked_user_id);
      } else if (data.type === "error" && data.message) {
        showToast(data.message, "error");
      }

      state.wsListeners.forEach((fn) => {
        try {
          fn(data);
        } catch (err) {
          console.error("WS listener error:", err);
        }
      });
    };

    ws.onclose = () => {
      if (state.wsHeartbeat) {
        clearInterval(state.wsHeartbeat);
        state.wsHeartbeat = null;
      }
      if (!state.token) return;
      const delay = state.wsReconnectDelay;
      state.wsReconnectDelay = Math.min(8000, state.wsReconnectDelay * 1.8);
      setTimeout(connectWebSocket, delay);
    };
  }

  function updateBadgeCounters() {
    const notifBadge = document.getElementById("notif-badge");
    const mobileNotifBadge = document.getElementById("mobile-notif-badge");
    [notifBadge, mobileNotifBadge].forEach((badge) => {
      if (!badge) return;
      badge.textContent = String(state.unreadNotifications);
      badge.classList.toggle("hidden", state.unreadNotifications <= 0);
    });

    const msgBadge = document.getElementById("nav-msg-badge");
    if (msgBadge) {
      msgBadge.textContent = String(state.unreadMessages);
      msgBadge.classList.toggle("hidden", state.unreadMessages <= 0);
    }
  }

  function renderNotificationsList() {
    const list = document.getElementById("notif-list");
    if (!list) return;
    if (!state.notifications.length) {
      list.innerHTML = `<div class="empty-state">${escapeHtml(t("notifications_empty"))}</div>`;
      return;
    }
    list.innerHTML = state.notifications
      .map((n) => {
        const actorAvatar = n.actor ? avatarHtml(n.actor, "sm", false) : `<div class="avatar avatar-sm">★</div>`;
        return `
          <div class="notif-row ${n.is_read ? "" : "unread"}" data-notif-id="${n.id}" data-notif-link="${escapeHtml(n.link || "home.html")}">
            ${actorAvatar}
            <div style="min-width: 0; flex: 1;">
              <div class="notif-msg">${escapeHtml(n.message)}</div>
              <div class="notif-time">${escapeHtml(formatTime(n.created_at))}</div>
            </div>
          </div>
        `;
      })
      .join("");

    list.querySelectorAll(".notif-row").forEach((row) => {
      row.addEventListener("click", async () => {
        const nid = Number(row.dataset.notifId);
        const link = row.dataset.notifLink || "home.html";
        try {
          await apiFetch("/api/notifications/read", {
            method: "POST",
            body: JSON.stringify({ notification_id: nid }),
          });
        } catch (_e) {}
        window.location.href = `/${link.replace(/^\//, "")}`;
      });
    });
  }

  async function loadNotifications() {
    try {
      const data = await apiFetch("/api/notifications");
      state.notifications = data.notifications || [];
      state.unreadNotifications = data.unread_count || 0;
      updateBadgeCounters();
      renderNotificationsList();
    } catch (_e) {}
  }

  function hydrateSidebarShell() {
    const avatarHost = document.getElementById("sidebar-user-avatar");
    const nameHost = document.getElementById("sidebar-user-name");
    const rankHost = document.getElementById("sidebar-user-rank");
    if (avatarHost && state.user) {
      avatarHost.innerHTML = avatarHtml(state.user, "sm", false);
    }
    if (nameHost && state.user) {
      nameHost.textContent = state.user.nickname;
    }
    if (rankHost && state.user && state.user.rank) {
      rankHost.outerHTML = `<span id="sidebar-user-rank" class="rank-badge rank-${escapeHtml(state.user.rank.tier)}">${state.user.rank.tier === "golden-circle" ? "👑" : state.user.rank.tier === "active-voice" ? "⚡" : "✦"} ${escapeHtml(state.user.rank.label)}</span>`;
    }

    const mobileToggle = document.getElementById("mobile-menu-toggle");
    const sidebar = document.getElementById("left-sidebar");
    if (mobileToggle && sidebar) {
      mobileToggle.addEventListener("click", () => {
        sidebar.classList.toggle("open");
      });
    }

    // Global Search Bar
    const searchWrap = document.getElementById("global-search-wrap");
    const searchInput = document.getElementById("global-search-input");
    const searchResults = document.getElementById("global-search-results");
    const mobileSearchBtn = document.getElementById("mobile-search-trigger");
    if (mobileSearchBtn && sidebar && searchInput) {
      mobileSearchBtn.addEventListener("click", () => {
        sidebar.classList.add("open");
        setTimeout(() => searchInput.focus(), 40);
      });
    }
    if (searchWrap && searchInput && searchResults) {
      let debounceTimer = null;
      let abortCtrl = null;

      const renderGlobalResults = (data) => {
        const users = data.users || [];
        const groups = data.groups || [];
        const posts = data.posts || [];
        if (!users.length && !groups.length && !posts.length) {
          searchResults.innerHTML = `<div class="empty-state" style="padding: 16px;">${escapeHtml(t("no_results"))}</div>`;
          searchResults.classList.remove("hidden");
          return;
        }
        let html = "";
        if (users.length) {
          html += `<div class="search-section-label">Users</div>`;
          html += users
            .map(
              (u) => `
              <a class="search-result-item" href="/profile.html?user=${u.id}">
                ${avatarHtml(u, "sm", true)}
                <div class="search-result-meta">
                  <div class="search-result-title">${escapeHtml(u.nickname)} ${rankBadgeHtml(u)}</div>
                  <div class="search-result-sub">${escapeHtml(u.bio ? u.bio.slice(0, 48) : "Member")}</div>
                </div>
              </a>
            `
            )
            .join("");
        }
        if (groups.length) {
          html += `<div class="search-section-label">Groups</div>`;
          html += groups
            .map(
              (g) => `
              <a class="search-result-item" href="/groups.html?group=${g.id}">
                <div class="avatar avatar-sm">🛡️</div>
                <div class="search-result-meta">
                  <div class="search-result-title">${escapeHtml(g.name)} <span class="badge ${g.group_type === "public" ? "badge-gold" : "badge-dark"}">${escapeHtml(g.group_type)}</span></div>
                  <div class="search-result-sub">${g.member_count} members • ${escapeHtml((g.description || "Circle").slice(0, 40))}</div>
                </div>
              </a>
            `
            )
            .join("");
        }
        if (posts.length) {
          html += `<div class="search-section-label">Posts</div>`;
          html += posts
            .map((p) => {
              const authorLabel = p.is_anonymous ? "Anonymous Member" : p.author ? p.author.nickname : "Member";
              const snippet = p.content || (p.poll ? p.poll.question : "[Media]");
              return `
                <a class="search-result-item" href="/home.html#post-${p.id}">
                  ${avatarHtml(p.author || {}, "sm", false)}
                  <div class="search-result-meta">
                    <div class="search-result-title">${escapeHtml(authorLabel)}</div>
                    <div class="search-result-sub">${escapeHtml(snippet.slice(0, 64))}</div>
                  </div>
                </a>
              `;
            })
            .join("");
        }
        searchResults.innerHTML = html;
        searchResults.classList.remove("hidden");
      };

      searchInput.addEventListener("input", () => {
        const q = searchInput.value.trim();
        if (debounceTimer) clearTimeout(debounceTimer);
        if (!q) {
          if (abortCtrl) abortCtrl.abort();
          searchResults.classList.add("hidden");
          searchResults.innerHTML = "";
          return;
        }
        debounceTimer = setTimeout(async () => {
          if (abortCtrl) abortCtrl.abort();
          abortCtrl = new AbortController();
          try {
            const data = await apiFetch(`/api/search?q=${encodeURIComponent(q)}`, {
              signal: abortCtrl.signal,
            });
            renderGlobalResults(data);
          } catch (err) {
            if (err.name !== "AbortError") {
              searchResults.classList.add("hidden");
            }
          }
        }, 220);
      });

      searchInput.addEventListener("focus", () => {
        if (searchInput.value.trim() && searchResults.innerHTML.trim()) {
          searchResults.classList.remove("hidden");
        }
      });

      document.addEventListener("click", (e) => {
        if (!searchWrap.contains(e.target)) {
          searchResults.classList.add("hidden");
        }
      });
    }

    const bellBtn = document.getElementById("notif-bell-btn");
    const mobileBellBtn = document.getElementById("mobile-notif-trigger");
    const popover = document.getElementById("notif-popover");
    const markReadBtn = document.getElementById("notif-mark-read-btn");

    const togglePopover = (e) => {
      e.stopPropagation();
      if (!popover) return;
      popover.classList.toggle("hidden");
      if (!popover.classList.contains("hidden")) {
        loadNotifications();
      }
    };

    if (bellBtn) bellBtn.addEventListener("click", togglePopover);
    if (mobileBellBtn) {
      mobileBellBtn.addEventListener("click", (e) => {
        if (sidebar) sidebar.classList.add("open");
        togglePopover(e);
      });
    }
    if (popover) {
      popover.addEventListener("click", (e) => e.stopPropagation());
      document.addEventListener("click", () => popover.classList.add("hidden"));
    }

    if (markReadBtn) {
      markReadBtn.addEventListener("click", async () => {
        try {
          await apiFetch("/api/notifications/read", {
            method: "POST",
            body: JSON.stringify({}),
          });
          state.unreadNotifications = 0;
          state.notifications.forEach((n) => {
            n.is_read = true;
          });
          updateBadgeCounters();
          renderNotificationsList();
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    }

    const logoutBtn = document.getElementById("logout-btn");
    if (logoutBtn) {
      logoutBtn.addEventListener("click", async () => {
        try {
          await apiFetch("/api/auth/logout", { method: "POST" });
        } catch (_e) {}
        clearSession();
        if (state.ws) state.ws.close();
        window.location.href = "/index.html";
      });
    }
  }

  async function ensureAuthenticatedSession() {
    const token = getToken();
    if (!token) {
      window.location.href = "/index.html";
      return false;
    }
    state.token = token;
    try {
      const meData = await apiFetch("/api/auth/me");
      state.user = meData.user;
      state.unreadNotifications = meData.unread_notifications || 0;
      state.unreadMessages = meData.unread_messages || 0;
      state.blockedIds = new Set(meData.blocked_ids || []);
      state.onlineIds = new Set(meData.online_user_ids || []);
      saveSession(token, meData.user);
      hydrateSidebarShell();
      updateBadgeCounters();
      loadNotifications();
      connectWebSocket();
      return true;
    } catch (_err) {
      clearSession();
      window.location.href = "/index.html";
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Shared Post Rendering & Interactions (Home & Profile)
  // -------------------------------------------------------------------------
  function renderPollHtml(poll, targetPostId) {
    if (!poll) return "";
    const optionsHtml = poll.options
      .map((opt) => {
        const isVoted = poll.user_vote_option_id === opt.id;
        return `
          <button type="button" class="poll-option-btn ${isVoted ? "voted" : ""}" data-poll-vote-post="${targetPostId || ""}" data-option-id="${opt.id}">
            <span class="poll-fill" style="width: ${opt.percentage}%;"></span>
            <span class="poll-option-label">${isVoted ? "✓ " : ""}${escapeHtml(opt.text)}</span>
            <span class="poll-option-pct">${opt.percentage}% (${opt.votes_count})</span>
          </button>
        `;
      })
      .join("");

    return `
      <div class="poll-box" data-poll-id="${poll.id}">
        <div class="poll-question">${escapeHtml(poll.question)}</div>
        <div class="poll-options-list">${optionsHtml}</div>
        <div class="poll-footer">${poll.total_votes} ${escapeHtml(t("poll_votes_label"))}</div>
      </div>
    `;
  }

  function renderSharedEmbedHtml(sharedPost) {
    if (!sharedPost) return "";
    const author = sharedPost.author || {};
    const isAnon = Boolean(sharedPost.is_anonymous || author.is_anonymous);
    const authorHtml = isAnon
      ? `<span style="font-weight: 700; color: var(--gold-bright);">Anonymous Member</span>`
      : `<a href="/profile.html?user=${author.id || ""}" style="font-weight: 700; color: var(--gold-bright);">${escapeHtml(author.nickname || "Unknown")}</a> ${rankBadgeHtml(author)}`;
    return `
      <div class="shared-embed">
        <div class="shared-embed-header">
          ${avatarHtml(author, "sm", false)}
          ${authorHtml}
          <span class="post-time">${escapeHtml(formatTime(sharedPost.created_at))}</span>
        </div>
        ${sharedPost.content ? `<div style="font-size: 0.9rem; white-space: pre-wrap;">${formatPostTextHtml(sharedPost.content)}</div>` : ""}
        ${renderYouTubeEmbedsHtml(sharedPost.content)}
        ${sharedPost.image_url ? `<img class="post-image" style="max-height: 280px; margin-top: 8px; margin-bottom: 0;" src="${escapeHtml(sharedPost.image_url)}" alt="Shared image" data-lightbox-src="${escapeHtml(sharedPost.image_url)}" />` : ""}
        ${sharedPost.poll ? `<div style="margin-top: 8px;">${renderPollHtml(sharedPost.poll, sharedPost.id)}</div>` : ""}
      </div>
    `;
  }

  function renderCommentHtml(comment) {
    const author = comment.author || {};
    const isMine = Boolean(state.user && author.id === state.user.id);
    const editedTag = comment.updated_at
      ? `<span class="edited-tag">${escapeHtml(t("post_edited_tag"))}</span>`
      : "";
    const editBtn = isMine
      ? `<button type="button" class="btn-micro" data-edit-comment="${comment.id}">✏️ ${escapeHtml(t("post_edit"))}</button>`
      : "";

    return `
      <div class="comment-item" data-comment-id="${comment.id}">
        ${avatarHtml(author, "sm", false)}
        <div class="comment-bubble">
          <div class="comment-actions-row">
            <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0;">
              <a href="/profile.html?user=${author.id}" class="comment-author">${escapeHtml(author.nickname)}</a>
              ${rankBadgeHtml(author)}
              <span class="post-time">${escapeHtml(formatTime(comment.created_at))}</span>
              ${editedTag}
            </div>
            ${editBtn}
          </div>
          <div class="comment-text">${escapeHtml(comment.content)}</div>
        </div>
      </div>
    `;
  }

  function renderPostCard(post) {
    const author = post.author || {};
    const isAnon = Boolean(post.is_anonymous || author.is_anonymous);
    const isMine = Boolean(post.is_mine || (state.user && !isAnon && author.id === state.user.id));
    const sharedBadge = post.shared_post
      ? `<span style="font-size: 0.8rem; color: var(--text-muted);">${escapeHtml(t("post_shared_label"))}</span>`
      : "";
    const anonBadge = isAnon
      ? `<span class="badge badge-gold">🕵️ Whisper</span>`
      : "";
    const editedTag = post.updated_at
      ? `<span class="edited-tag">${escapeHtml(t("post_edited_tag"))}</span>`
      : "";

    let actionButtons = "";
    if (isMine) {
      actionButtons = `
        <button type="button" class="btn btn-outline btn-xs" data-edit-post="${post.id}">✏️ ${escapeHtml(t("post_edit"))}</button>
        <button type="button" class="btn btn-danger btn-xs" data-delete-post="${post.id}">${escapeHtml(t("post_delete"))}</button>
      `;
    } else if (!isAnon && author.id) {
      actionButtons = `
        <a href="/messages.html?user=${author.id}" class="btn btn-outline btn-xs">${escapeHtml(t("btn_secret_chat"))}</a>
        <button type="button" class="btn btn-ghost btn-xs" data-block-user="${author.id}" data-block-name="${escapeHtml(author.nickname)}">${escapeHtml(t("btn_block_user"))}</button>
      `;
    }

    const authorNameHtml = isAnon
      ? `<span class="post-author-name" style="color: var(--gold-bright);">Anonymous Member</span>`
      : `<a href="/profile.html?user=${author.id}" class="post-author-name">${escapeHtml(author.nickname)}</a> ${rankBadgeHtml(author)}`;

    const commentsHtml = (post.comments || []).map(renderCommentHtml).join("");
    const bookmarked = Boolean(post.bookmarked_by_me);

    return `
      <article id="post-${post.id}" class="post-card card" data-post-id="${post.id}" ${!isAnon && author.id ? `data-author-id="${author.id}"` : ""}>
        <header class="post-header">
          <div class="post-author-row">
            ${avatarHtml(author, "", !isAnon)}
            <div>
              <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                ${authorNameHtml}
                ${anonBadge}
                ${sharedBadge}
              </div>
              <div class="post-time">${escapeHtml(formatTime(post.created_at))} ${editedTag}</div>
            </div>
          </div>
          <div style="display: flex; gap: 6px; flex-wrap: wrap;">${actionButtons}</div>
        </header>

        <div class="post-body-container">
          ${post.content ? `<div class="post-body">${formatPostTextHtml(post.content)}</div>` : ""}
          ${renderYouTubeEmbedsHtml(post.content)}
        </div>
        ${post.image_url ? `<img class="post-image" src="${escapeHtml(post.image_url)}" alt="Post image" data-lightbox-src="${escapeHtml(post.image_url)}" />` : ""}
        ${renderPollHtml(post.poll, post.id)}
        ${renderSharedEmbedHtml(post.shared_post)}

        <div class="post-footer-actions">
          <button type="button" class="post-action-btn ${post.liked_by_me ? "liked" : ""}" data-like-post="${post.id}">
            <span>★</span>
            <span data-i18n="post_like">${escapeHtml(t("post_like"))}</span>
            <span class="like-count">(${post.likes_count})</span>
          </button>
          <button type="button" class="post-action-btn" data-focus-comment="${post.id}">
            <span>💬</span>
            <span data-i18n="post_comment">${escapeHtml(t("post_comment"))}</span>
            <span class="comment-count">(${post.comments_count})</span>
          </button>
          <button type="button" class="post-action-btn" data-share-post="${post.id}">
            <span>🔁</span>
            <span data-i18n="post_share">${escapeHtml(t("post_share"))}</span>
            <span class="share-count">(${post.shares_count})</span>
          </button>
          <button type="button" class="post-action-btn ${bookmarked ? "bookmarked" : ""}" data-bookmark-post="${post.id}">
            <span>🔖</span>
            <span class="bookmark-label">${escapeHtml(bookmarked ? t("post_saved") : t("post_save"))}</span>
          </button>
        </div>

        <div class="comments-section">
          <div class="comments-list" data-comments-list="${post.id}" style="display: flex; flex-direction: column; gap: 8px;">
            ${commentsHtml}
          </div>
          <form class="comment-form" data-comment-form="${post.id}">
            <div class="emoji-input-wrap comment-emoji-wrap">
              <input
                type="text"
                class="input"
                style="padding: 8px 42px 8px 12px; font-size: 0.88rem;"
                placeholder="${escapeHtml(t("post_comment_placeholder"))}"
                required
              />
              <button type="button" class="btn btn-outline btn-xs emoji-picker-trigger" data-comment-emoji-btn aria-label="${escapeHtml(t("emoji_picker_label"))}">😊</button>
            </div>
            <button type="submit" class="btn btn-outline btn-sm">${escapeHtml(t("post_comment_send"))}</button>
          </form>
        </div>
      </article>
    `;
  }

  function bindPostInteractions(container, postsStore, onOpenShareModal, onBookmarkToggled) {
    if (!container || container.dataset.bound === "1") return;
    container.dataset.bound = "1";

    if (window.AurumEmoji) {
      window.AurumEmoji.attachDelegated(container, "[data-comment-emoji-btn]");
    }

    container.addEventListener("click", async (e) => {
      const lightboxImg = e.target.closest("[data-lightbox-src]");
      if (lightboxImg) {
        openLightbox(lightboxImg.dataset.lightboxSrc);
        return;
      }

      const likeBtn = e.target.closest("[data-like-post]");
      if (likeBtn) {
        const postId = Number(likeBtn.dataset.likePost);
        try {
          const res = await apiFetch(`/api/posts/${postId}/like`, { method: "POST" });
          likeBtn.classList.toggle("liked", res.liked);
          const cnt = likeBtn.querySelector(".like-count");
          if (cnt) cnt.textContent = `(${res.likes_count})`;
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }

      const bookmarkBtn = e.target.closest("[data-bookmark-post]");
      if (bookmarkBtn) {
        const postId = Number(bookmarkBtn.dataset.bookmarkPost);
        try {
          const res = await apiFetch(`/api/posts/${postId}/bookmark`, { method: "POST" });
          const post = postsStore.find((p) => p.id === postId);
          if (post) post.bookmarked_by_me = Boolean(res.bookmarked);
          bookmarkBtn.classList.toggle("bookmarked", Boolean(res.bookmarked));
          const lbl = bookmarkBtn.querySelector(".bookmark-label");
          if (lbl) lbl.textContent = res.bookmarked ? t("post_saved") : t("post_save");
          showToast(res.bookmarked ? "Saved to Bookmarks!" : "Removed from Bookmarks.", "info");
          if (onBookmarkToggled) onBookmarkToggled(postId, Boolean(res.bookmarked));
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }

      const focusBtn = e.target.closest("[data-focus-comment]");
      if (focusBtn) {
        const postId = Number(focusBtn.dataset.focusComment);
        const input = container.querySelector(`[data-comment-form="${postId}"] input`);
        if (input) input.focus();
        return;
      }

      const editPostBtn = e.target.closest("[data-edit-post]");
      if (editPostBtn) {
        const postId = Number(editPostBtn.dataset.editPost);
        const card = container.querySelector(`[data-post-id="${postId}"]`);
        const bodyContainer = card ? card.querySelector(".post-body-container") : null;
        const post = postsStore.find((p) => p.id === postId);
        if (!card || !bodyContainer || !post || bodyContainer.querySelector(".inline-edit-box")) return;

        bodyContainer.innerHTML = `
          <form class="inline-edit-box" data-edit-post-form="${postId}">
            <textarea class="textarea" rows="3">${escapeHtml(post.content || "")}</textarea>
            <div style="display: flex; justify-content: flex-end; gap: 8px;">
              <button type="button" class="btn btn-ghost btn-xs" data-cancel-edit-post="${postId}">${escapeHtml(t("cancel"))}</button>
              <button type="submit" class="btn btn-gold btn-xs">${escapeHtml(t("save"))}</button>
            </div>
          </form>
        `;
        const ta = bodyContainer.querySelector("textarea");
        if (ta) {
          ta.focus();
          ta.setSelectionRange(ta.value.length, ta.value.length);
        }
        return;
      }

      const cancelEditPostBtn = e.target.closest("[data-cancel-edit-post]");
      if (cancelEditPostBtn) {
        const postId = Number(cancelEditPostBtn.dataset.cancelEditPost);
        const card = container.querySelector(`[data-post-id="${postId}"]`);
        const bodyContainer = card ? card.querySelector(".post-body-container") : null;
        const post = postsStore.find((p) => p.id === postId);
        if (bodyContainer && post) {
          bodyContainer.innerHTML = `
            ${post.content ? `<div class="post-body">${formatPostTextHtml(post.content)}</div>` : ""}
            ${renderYouTubeEmbedsHtml(post.content)}
          `;
        }
        return;
      }

      const editCommentBtn = e.target.closest("[data-edit-comment]");
      if (editCommentBtn) {
        const commentId = Number(editCommentBtn.dataset.editComment);
        const item = container.querySelector(`[data-comment-id="${commentId}"]`);
        const textEl = item ? item.querySelector(".comment-text") : null;
        if (!item || !textEl || item.querySelector("[data-edit-comment-form]")) return;
        const origText = textEl.textContent || "";
        textEl.classList.add("hidden");
        textEl.insertAdjacentHTML(
          "afterend",
          `
          <form class="inline-edit-box" style="margin-top: 6px; margin-bottom: 0;" data-edit-comment-form="${commentId}">
            <input type="text" class="input" style="padding: 6px 10px; font-size: 0.85rem;" value="${escapeHtml(origText)}" maxlength="2000" required />
            <div style="display: flex; justify-content: flex-end; gap: 6px;">
              <button type="button" class="btn btn-ghost btn-xs" data-cancel-edit-comment="${commentId}">${escapeHtml(t("cancel"))}</button>
              <button type="submit" class="btn btn-gold btn-xs">${escapeHtml(t("save"))}</button>
            </div>
          </form>
        `
        );
        const inp = item.querySelector("[data-edit-comment-form] input");
        if (inp) {
          inp.focus();
          inp.setSelectionRange(inp.value.length, inp.value.length);
        }
        return;
      }

      const cancelEditCommentBtn = e.target.closest("[data-cancel-edit-comment]");
      if (cancelEditCommentBtn) {
        const commentId = Number(cancelEditCommentBtn.dataset.cancelEditComment);
        const item = container.querySelector(`[data-comment-id="${commentId}"]`);
        if (!item) return;
        const form = item.querySelector("[data-edit-comment-form]");
        const textEl = item.querySelector(".comment-text");
        if (form) form.remove();
        if (textEl) textEl.classList.remove("hidden");
        return;
      }

      const shareBtn = e.target.closest("[data-share-post]");
      if (shareBtn) {
        const postId = Number(shareBtn.dataset.sharePost);
        const post = postsStore.find((p) => p.id === postId);
        if (post && onOpenShareModal) {
          onOpenShareModal(post);
        } else if (post) {
          const ok = await showConfirmModal("Share Post?", "Re-share this post to the live feed?");
          if (!ok) return;
          try {
            await apiFetch("/api/posts", {
              method: "POST",
              body: JSON.stringify({ content: "", shared_post_id: postId }),
            });
            showToast("Post shared to feed!", "success");
          } catch (err) {
            showToast(err.message, "error");
          }
        }
        return;
      }

      const voteBtn = e.target.closest("[data-poll-vote-post]");
      if (voteBtn) {
        const postCard = voteBtn.closest("[data-post-id]");
        const postId = Number(voteBtn.dataset.pollVotePost || (postCard ? postCard.dataset.postId : 0));
        const optionId = Number(voteBtn.dataset.optionId);
        if (!postId) return;
        try {
          const res = await apiFetch(`/api/posts/${postId}/vote`, {
            method: "POST",
            body: JSON.stringify({ option_id: optionId }),
          });
          const post = postsStore.find((p) => p.id === postId);
          if (post) post.poll = res.poll;
          const pollBox = voteBtn.closest(".poll-box");
          if (pollBox && res.poll) {
            pollBox.outerHTML = renderPollHtml(res.poll, postId);
          }
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }

      const delBtn = e.target.closest("[data-delete-post]");
      if (delBtn) {
        const postId = Number(delBtn.dataset.deletePost);
        const ok = await showConfirmModal("Delete Post?", "This post will be permanently deleted.");
        if (!ok) return;
        try {
          await apiFetch(`/api/posts/${postId}`, { method: "DELETE" });
          const card = container.querySelector(`[data-post-id="${postId}"]`);
          if (card) card.remove();
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }

      const blockBtn = e.target.closest("[data-block-user]");
      if (blockBtn) {
        const targetId = Number(blockBtn.dataset.blockUser);
        const targetName = blockBtn.dataset.blockName || "this user";
        const ok = await showConfirmModal(
          `Block ${targetName}?`,
          "Their posts and comments will be hidden and they will not be able to message or add you."
        );
        if (!ok) return;
        try {
          await apiFetch(`/api/users/${targetId}/block`, { method: "POST" });
          state.blockedIds.add(targetId);
          container.querySelectorAll(`[data-author-id="${targetId}"]`).forEach((el) => el.remove());
          showToast(`Blocked ${targetName}.`, "success");
        } catch (err) {
          showToast(err.message, "error");
        }
      }
    });

    container.addEventListener("submit", async (e) => {
      const editPostForm = e.target.closest("[data-edit-post-form]");
      if (editPostForm) {
        e.preventDefault();
        const postId = Number(editPostForm.dataset.editPostForm);
        const textarea = editPostForm.querySelector("textarea");
        const content = textarea ? textarea.value.trim() : "";
        try {
          const res = await apiFetch(`/api/posts/${postId}`, {
            method: "PUT",
            body: JSON.stringify({ content }),
          });
          const idx = postsStore.findIndex((p) => p.id === postId);
          if (idx >= 0) postsStore[idx] = res.post;
          const card = container.querySelector(`[data-post-id="${postId}"]`);
          if (card) {
            card.outerHTML = renderPostCard(res.post);
          }
          showToast("Post updated!", "success");
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }

      const editCommentForm = e.target.closest("[data-edit-comment-form]");
      if (editCommentForm) {
        e.preventDefault();
        const commentId = Number(editCommentForm.dataset.editCommentForm);
        const input = editCommentForm.querySelector("input");
        const content = input ? input.value.trim() : "";
        if (!content) return;
        try {
          const res = await apiFetch(`/api/comments/${commentId}`, {
            method: "PUT",
            body: JSON.stringify({ content }),
          });
          const item = container.querySelector(`[data-comment-id="${commentId}"]`);
          if (item && res.comment) {
            item.outerHTML = renderCommentHtml(res.comment);
          }
          showToast("Comment updated!", "success");
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }

      const form = e.target.closest("[data-comment-form]");
      if (!form) return;
      e.preventDefault();
      const postId = Number(form.dataset.commentForm);
      const input = form.querySelector("input");
      const content = input ? input.value.trim() : "";
      if (!content) return;
      try {
        const res = await apiFetch(`/api/posts/${postId}/comments`, {
          method: "POST",
          body: JSON.stringify({ content }),
        });
        input.value = "";
        const listEl = container.querySelector(`[data-comments-list="${postId}"]`);
        if (listEl && !listEl.querySelector(`[data-comment-id="${res.comment.id}"]`)) {
          listEl.insertAdjacentHTML("beforeend", renderCommentHtml(res.comment));
          const cnt = container.querySelector(`[data-focus-comment="${postId}"] .comment-count`);
          if (cnt) cnt.textContent = `(${listEl.querySelectorAll(".comment-item").length})`;
        }
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  }

  // -------------------------------------------------------------------------
  // Page 1: Entry Gate (index.html)
  // -------------------------------------------------------------------------
  async function initEntryPage() {
    const existingToken = getToken();
    if (existingToken) {
      state.token = existingToken;
      try {
        await apiFetch("/api/auth/me");
        window.location.href = "/home.html";
        return;
      } catch (_e) {
        clearSession();
      }
    }

    const nickInput = document.getElementById("entry-nickname");
    const recInput = document.getElementById("entry-recovery-code");
    const rulesCheck = document.getElementById("entry-rules-checkbox");
    const submitBtn = document.getElementById("entry-submit-btn");
    const errorBox = document.getElementById("entry-error");
    const form = document.getElementById("entry-form");
    const securityQuestionInput = document.getElementById("entry-security-question");
    const securityAnswerInput = document.getElementById("entry-security-answer");
    const securityFieldsBox = document.getElementById("entry-security-fields");

    const openForgotBtn = document.getElementById("open-forgot-modal-btn");
    const forgotModal = document.getElementById("forgot-recovery-modal");
    const forgotCloseBtn = document.getElementById("forgot-close-btn");
    const forgotError = document.getElementById("forgot-error");
    const forgotForm = document.getElementById("forgot-recover-form");
    const forgotNickname = document.getElementById("forgot-nickname");
    const forgotDetectedQuestion = document.getElementById("forgot-detected-question");
    const forgotAnswer = document.getElementById("forgot-security-answer");
    const forgotSubmitBtn = document.getElementById("forgot-submit-btn");
    const forgotRevealedPanel = document.getElementById("forgot-revealed-panel");
    const forgotRevealedCode = document.getElementById("forgot-revealed-code");
    const forgotCopyBtn = document.getElementById("forgot-copy-btn");
    const forgotContinueBtn = document.getElementById("forgot-continue-btn");

    const rulesModal = document.getElementById("rules-modal");
    const openRulesBtn = document.getElementById("open-rules-btn");
    const closeRulesBtn = document.getElementById("close-rules-btn");
    const acceptRulesBtn = document.getElementById("accept-rules-btn");

    const recoveryModal = document.getElementById("recovery-modal");
    const generatedCodeEl = document.getElementById("generated-recovery-code");
    const copyRecoveryBtn = document.getElementById("copy-recovery-btn");
    const continueBtn = document.getElementById("continue-platform-btn");
    const closeRecModalBtn = document.getElementById("close-recovery-modal-btn");

    function updateButtonState() {
      const hasNick = nickInput.value.trim().length > 0;
      submitBtn.disabled = !(hasNick && rulesCheck.checked);
      if (securityFieldsBox) {
        const hasRecCode = recInput.value.trim().length > 0;
        securityFieldsBox.style.opacity = hasRecCode ? "0.45" : "1";
      }
    }

    nickInput.addEventListener("input", updateButtonState);
    recInput.addEventListener("input", updateButtonState);
    rulesCheck.addEventListener("change", updateButtonState);
    updateButtonState();

    openRulesBtn.addEventListener("click", () => rulesModal.classList.remove("hidden"));
    closeRulesBtn.addEventListener("click", () => rulesModal.classList.add("hidden"));
    acceptRulesBtn.addEventListener("click", () => {
      rulesModal.classList.add("hidden");
    });

    let lookupTimer = null;
    async function lookupForgotQuestion(nick) {
      const cleaned = (nick || "").trim();
      if (cleaned.length < 2) {
        forgotDetectedQuestion.classList.add("hidden");
        forgotDetectedQuestion.textContent = "";
        return;
      }
      try {
        const info = await apiFetch(`/api/auth/security-question?nickname=${encodeURIComponent(cleaned)}`);
        if (info.has_question && info.question_text) {
          forgotDetectedQuestion.textContent = `Security Question: ${info.question_text}`;
          forgotDetectedQuestion.classList.remove("hidden");
        } else if (info.found) {
          forgotDetectedQuestion.textContent = "No security question has been configured for this nickname yet.";
          forgotDetectedQuestion.classList.remove("hidden");
        } else {
          forgotDetectedQuestion.classList.add("hidden");
          forgotDetectedQuestion.textContent = "";
        }
      } catch (_e) {}
    }

    if (openForgotBtn && forgotModal) {
      openForgotBtn.addEventListener("click", () => {
        forgotError.classList.add("hidden");
        forgotForm.classList.remove("hidden");
        forgotRevealedPanel.classList.add("hidden");
        forgotAnswer.value = "";
        if (!forgotNickname.value.trim() && nickInput.value.trim()) {
          forgotNickname.value = nickInput.value.trim();
        }
        forgotModal.classList.remove("hidden");
        if (forgotNickname.value.trim()) {
          lookupForgotQuestion(forgotNickname.value);
          forgotAnswer.focus();
        } else {
          forgotNickname.focus();
        }
      });

      const closeForgotModal = () => {
        forgotModal.classList.add("hidden");
      };
      forgotCloseBtn.addEventListener("click", closeForgotModal);

      forgotNickname.addEventListener("input", () => {
        if (lookupTimer) clearTimeout(lookupTimer);
        lookupTimer = setTimeout(() => lookupForgotQuestion(forgotNickname.value), 280);
      });
      forgotNickname.addEventListener("blur", () => lookupForgotQuestion(forgotNickname.value));

      forgotForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        forgotError.classList.add("hidden");
        const nickname = forgotNickname.value.trim();
        const security_answer = forgotAnswer.value;
        if (nickname.length < 2 || security_answer.trim().length < 1) {
          forgotError.textContent = "Enter your nickname and secret security answer.";
          forgotError.classList.remove("hidden");
          return;
        }
        forgotSubmitBtn.disabled = true;
        try {
          const res = await apiFetch("/api/recover-account", {
            method: "POST",
            body: JSON.stringify({
              nickname,
              security_answer,
              agreed_rules: true,
            }),
          });
          saveSession(res.token, res.user);
          forgotRevealedCode.textContent = res.recovery_code;
          forgotForm.classList.add("hidden");
          forgotRevealedPanel.classList.remove("hidden");
        } catch (err) {
          forgotError.textContent = err.message;
          forgotError.classList.remove("hidden");
        } finally {
          forgotSubmitBtn.disabled = false;
        }
      });

      forgotCopyBtn.addEventListener("click", () => {
        copyToClipboard(forgotRevealedCode.textContent.trim());
      });
      forgotContinueBtn.addEventListener("click", () => {
        window.location.href = "/home.html";
      });
    }

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      errorBox.classList.add("hidden");
      const nickname = nickInput.value.trim();
      const recovery_code = recInput.value.trim() || null;
      const security_question = securityQuestionInput.value || null;
      const security_answer = securityAnswerInput.value;

      if (nickname.length < 2) {
        errorBox.textContent = "Nickname must be at least 2 characters.";
        errorBox.classList.remove("hidden");
        return;
      }
      if (!recovery_code && (!security_question || security_answer.trim().length < 2)) {
        errorBox.textContent = "Choose a security question and enter an answer of at least 2 characters to register.";
        errorBox.classList.remove("hidden");
        return;
      }

      submitBtn.disabled = true;
      try {
        const res = await apiFetch("/api/auth/enter", {
          method: "POST",
          body: JSON.stringify({
            nickname,
            recovery_code,
            security_question,
            security_answer,
            agreed_rules: rulesCheck.checked,
          }),
        });

        saveSession(res.token, res.user);
        if (res.is_new) {
          try {
            localStorage.setItem(STORAGE_RECOVERY_BANNER, res.recovery_code);
          } catch (_e) {}
          generatedCodeEl.textContent = res.recovery_code;
          recoveryModal.classList.remove("hidden");
        } else {
          window.location.href = "/home.html";
        }
      } catch (err) {
        errorBox.textContent = err.message;
        errorBox.classList.remove("hidden");
        updateButtonState();
      }
    });

    copyRecoveryBtn.addEventListener("click", () => {
      copyToClipboard(generatedCodeEl.textContent.trim());
    });

    const proceedToHome = () => {
      window.location.href = "/home.html";
    };
    continueBtn.addEventListener("click", proceedToHome);
    closeRecModalBtn.addEventListener("click", proceedToHome);
  }

  // -------------------------------------------------------------------------
  // Page 2: Home Feed (home.html)
  // -------------------------------------------------------------------------
  async function initHomePage() {
    if (!(await ensureAuthenticatedSession())) return;

    // Recovery reminder banner
    const banner = document.getElementById("home-recovery-banner");
    const bannerCodeEl = document.getElementById("home-recovery-code-text");
    const bannerCopyBtn = document.getElementById("home-recovery-copy-btn");
    const bannerDismissBtn = document.getElementById("home-recovery-dismiss-btn");
    let pendingCode = null;
    try {
      pendingCode = localStorage.getItem(STORAGE_RECOVERY_BANNER);
    } catch (_e) {}
    if (pendingCode && banner && bannerCodeEl) {
      bannerCodeEl.textContent = pendingCode;
      banner.classList.remove("hidden");
      bannerCopyBtn.addEventListener("click", () => copyToClipboard(pendingCode));
      bannerDismissBtn.addEventListener("click", () => {
        banner.classList.add("hidden");
        try {
          localStorage.removeItem(STORAGE_RECOVERY_BANNER);
        } catch (_e) {}
      });
    }

    const composerAvatar = document.getElementById("composer-avatar");
    const anonCheckbox = document.getElementById("composer-anon-checkbox");
    function updateComposerAvatarPreview() {
      if (!composerAvatar) return;
      if (anonCheckbox && anonCheckbox.checked) {
        composerAvatar.innerHTML = avatarHtml({ is_anonymous: true }, "", false);
      } else {
        composerAvatar.innerHTML = avatarHtml(state.user, "", false);
      }
    }
    updateComposerAvatarPreview();
    if (anonCheckbox) {
      anonCheckbox.addEventListener("change", updateComposerAvatarPreview);
    }

    // Composer State
    const composerText = document.getElementById("composer-text");
    attachEmoji(
      document.getElementById("composer-emoji-btn"),
      composerText,
      document.getElementById("composer-emoji-picker")
    );
    const imageInput = document.getElementById("composer-image-input");
    const imageBtn = document.getElementById("composer-image-btn");
    const imagePreview = document.getElementById("composer-image-preview");
    const imageImg = document.getElementById("composer-image-img");
    const imageInfo = document.getElementById("composer-image-info");
    const imageRemoveBtn = document.getElementById("composer-image-remove");

    const pollToggleBtn = document.getElementById("composer-poll-toggle-btn");
    const pollBuilder = document.getElementById("composer-poll-builder");
    const pollQuestionInput = document.getElementById("poll-question-input");
    const pollOptionsContainer = document.getElementById("poll-options-container");
    const pollAddOptionBtn = document.getElementById("poll-add-option-btn");
    const pollRemoveBuilderBtn = document.getElementById("poll-remove-builder-btn");
    const submitBtn = document.getElementById("composer-submit-btn");

    let selectedFile = null;
    let pollEnabled = false;
    let currentSort = "latest";
    let postsStore = [];

    function resetPollBuilder() {
      pollQuestionInput.value = "";
      pollOptionsContainer.innerHTML = "";
      addPollOptionInput();
      addPollOptionInput();
    }

    function addPollOptionInput() {
      const count = pollOptionsContainer.querySelectorAll(".poll-option-input-row").length;
      if (count >= 4) return;
      const row = document.createElement("div");
      row.className = "poll-option-input-row";
      row.innerHTML = `
        <input type="text" class="input poll-opt-input" maxlength="120" placeholder="${escapeHtml(t("composer_poll_option_placeholder"))} ${count + 1}" />
        ${count >= 2 ? `<button type="button" class="btn btn-danger btn-xs poll-del-opt">✕</button>` : ""}
      `;
      const delBtn = row.querySelector(".poll-del-opt");
      if (delBtn) {
        delBtn.addEventListener("click", () => {
          row.remove();
          pollAddOptionBtn.disabled = false;
        });
      }
      pollOptionsContainer.appendChild(row);
      pollAddOptionBtn.disabled = pollOptionsContainer.querySelectorAll(".poll-option-input-row").length >= 4;
    }

    resetPollBuilder();

    pollAddOptionBtn.addEventListener("click", addPollOptionInput);
    pollToggleBtn.addEventListener("click", () => {
      pollEnabled = !pollEnabled;
      pollBuilder.classList.toggle("hidden", !pollEnabled);
      if (pollEnabled && pollOptionsContainer.children.length < 2) resetPollBuilder();
    });
    pollRemoveBuilderBtn.addEventListener("click", () => {
      pollEnabled = false;
      pollBuilder.classList.add("hidden");
      resetPollBuilder();
    });

    imageBtn.addEventListener("click", () => imageInput.click());
    imageInput.addEventListener("change", async () => {
      const file = imageInput.files && imageInput.files[0];
      if (!file) return;
      try {
        const preview = await compressImage(file, 1280);
        selectedFile = file;
        imageImg.src = preview.previewUrl;
        imageInfo.textContent = `Compressed: ${formatBytes(preview.compressedSize)} (from ${formatBytes(preview.originalSize)})`;
        imagePreview.classList.remove("hidden");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
    imageRemoveBtn.addEventListener("click", () => {
      selectedFile = null;
      imageInput.value = "";
      imagePreview.classList.add("hidden");
      imageImg.src = "";
    });

    // Share modal
    const shareModal = document.getElementById("share-modal");
    const shareComment = document.getElementById("share-comment-input");
    const sharePreview = document.getElementById("share-original-preview");
    const shareConfirmBtn = document.getElementById("share-confirm-btn");
    const shareCancel1 = document.getElementById("share-cancel-btn");
    const shareCancel2 = document.getElementById("share-cancel-btn-2");
    let shareTargetPost = null;

    function openShareModal(post) {
      const root = post.shared_post || post;
      shareTargetPost = post;
      shareComment.value = "";
      sharePreview.innerHTML = `
        <div class="shared-embed-header">
          <strong style="color: var(--gold-bright);">${escapeHtml(root.author.nickname)}</strong>
        </div>
        <div style="font-size: 0.88rem; color: var(--text-secondary);">${escapeHtml(root.content || (root.poll ? root.poll.question : "[Media]"))}</div>
      `;
      shareModal.classList.remove("hidden");
    }
    const closeShareModal = () => {
      shareModal.classList.add("hidden");
      shareTargetPost = null;
    };
    shareCancel1.addEventListener("click", closeShareModal);
    shareCancel2.addEventListener("click", closeShareModal);

    shareConfirmBtn.addEventListener("click", async () => {
      if (!shareTargetPost) return;
      shareConfirmBtn.disabled = true;
      try {
        await apiFetch("/api/posts", {
          method: "POST",
          body: JSON.stringify({
            content: shareComment.value.trim(),
            shared_post_id: shareTargetPost.id,
          }),
        });
        closeShareModal();
        showToast("Post shared!", "success");
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        shareConfirmBtn.disabled = false;
      }
    });

    // Publish post
    submitBtn.addEventListener("click", async () => {
      const content = composerText.value.trim();
      let pollQuestion = null;
      let pollOptions = null;
      if (pollEnabled) {
        pollQuestion = pollQuestionInput.value.trim();
        pollOptions = Array.from(pollOptionsContainer.querySelectorAll(".poll-opt-input"))
          .map((el) => el.value.trim())
          .filter(Boolean);
        if (!pollQuestion || pollOptions.length < 2) {
          showToast("Poll needs a question and at least 2 options.", "error");
          return;
        }
      }

      if (!content && !selectedFile && !pollQuestion) {
        showToast("Write something, attach a photo, or create a poll.", "error");
        return;
      }

      submitBtn.disabled = true;
      try {
        let imageUrl = null;
        if (selectedFile) {
          const uploaded = await uploadCompressedImage(selectedFile, 1280);
          imageUrl = uploaded.url;
        }
        const res = await apiFetch("/api/posts", {
          method: "POST",
          body: JSON.stringify({
            content,
            image_url: imageUrl,
            poll_question: pollQuestion,
            poll_options: pollOptions,
            is_anonymous: Boolean(anonCheckbox && anonCheckbox.checked),
          }),
        });

        composerText.value = "";
        selectedFile = null;
        imageInput.value = "";
        imagePreview.classList.add("hidden");
        pollEnabled = false;
        pollBuilder.classList.add("hidden");
        resetPollBuilder();
        if (anonCheckbox) {
          anonCheckbox.checked = false;
          updateComposerAvatarPreview();
        }

        // Prepend immediately if WS hasn't delivered it yet
        if (!document.getElementById(`post-${res.post.id}`)) {
          postsStore.unshift(res.post);
          const empty = feedList.querySelector(".empty-state");
          if (empty) empty.remove();
          feedList.insertAdjacentHTML("afterbegin", renderPostCard(res.post));
        }
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        submitBtn.disabled = false;
      }
    });

    const feedList = document.getElementById("feed-list");
    bindPostInteractions(feedList, postsStore, openShareModal);

    async function loadFeed() {
      try {
        const data = await apiFetch(`/api/posts?sort=${currentSort}&limit=60`);
        postsStore.length = 0;
        (data.posts || []).forEach((p) => postsStore.push(p));
        if (!postsStore.length) {
          feedList.innerHTML = `<div class="card empty-state">${escapeHtml(t("feed_empty"))}</div>`;
          return;
        }
        feedList.innerHTML = postsStore.map(renderPostCard).join("");

        // Highlight post if deep-linked via #post-<id>
        if (window.location.hash && window.location.hash.startsWith("#post-")) {
          const target = document.getElementById(window.location.hash.slice(1));
          if (target) {
            target.scrollIntoView({ behavior: "smooth", block: "center" });
            target.classList.add("highlight-pulse");
            setTimeout(() => target.classList.remove("highlight-pulse"), 2500);
          }
        }
      } catch (err) {
        feedList.innerHTML = `<div class="card empty-state">${escapeHtml(err.message)}</div>`;
      }
    }

    document.querySelectorAll("[data-sort]").forEach((btn) => {
      btn.addEventListener("click", () => {
        currentSort = btn.dataset.sort;
        document.querySelectorAll("[data-sort]").forEach((b) => b.classList.toggle("active", b === btn));
        loadFeed();
      });
    });

    // Right Discovery Sidebar
    const groupsHost = document.getElementById("discovery-groups-list");
    const usersHost = document.getElementById("discovery-users-list");

    async function loadDiscoveryGroups() {
      try {
        const data = await apiFetch("/api/groups");
        const groups = (data.groups || []).slice(0, 5);
        if (!groups.length) {
          groupsHost.innerHTML = `<div class="empty-state" style="padding: 10px;">No groups yet. <a href="/groups.html">Create one</a></div>`;
          return;
        }
        groupsHost.innerHTML = groups
          .map((g) => {
            let actionHtml = "";
            if (g.my_status === "approved") {
              actionHtml = `<a href="/groups.html?group=${g.id}" class="btn btn-outline btn-xs">${escapeHtml(t("btn_open"))}</a>`;
            } else if (g.my_status === "pending") {
              actionHtml = `<span class="badge badge-dark">${escapeHtml(t("btn_pending"))}</span>`;
            } else if (g.group_type === "public") {
              actionHtml = `<button type="button" class="btn btn-gold btn-xs" data-quick-join="${g.id}">${escapeHtml(t("btn_join"))}</button>`;
            } else {
              actionHtml = `<button type="button" class="btn btn-outline btn-xs" data-quick-join="${g.id}">${escapeHtml(t("btn_request"))}</button>`;
            }
            return `
              <div class="discovery-item">
                <div class="discovery-item-info">
                  <div class="discovery-item-name">${escapeHtml(g.name)}</div>
                  <div class="discovery-item-sub">
                    <span class="badge ${g.group_type === "public" ? "badge-gold" : "badge-dark"}">${escapeHtml(g.group_type)}</span>
                    <span>${g.member_count} members</span>
                  </div>
                </div>
                ${actionHtml}
              </div>
            `;
          })
          .join("");
      } catch (_e) {}
    }

    groupsHost.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-quick-join]");
      if (!btn) return;
      const gid = Number(btn.dataset.quickJoin);
      btn.disabled = true;
      try {
        const res = await apiFetch(`/api/groups/${gid}/join`, { method: "POST" });
        if (res.status === "approved") {
          window.location.href = `/groups.html?group=${gid}`;
        } else {
          showToast("Join request sent!", "success");
          loadDiscoveryGroups();
        }
      } catch (err) {
        showToast(err.message, "error");
        btn.disabled = false;
      }
    });

    async function loadSuggestedUsers() {
      try {
        const data = await apiFetch("/api/users/suggested");
        const users = (data.users || []).slice(0, 6);
        if (!users.length) {
          usersHost.innerHTML = `<div class="empty-state" style="padding: 10px;">No other users yet.</div>`;
          return;
        }
        usersHost.innerHTML = users
          .map((u) => {
            let friendBtn = "";
            if (u.friendship_status === "friends") {
              friendBtn = `<span class="badge badge-gold">${escapeHtml(t("btn_friends"))}</span>`;
            } else if (u.friendship_status === "pending_sent") {
              friendBtn = `<span class="badge badge-dark">${escapeHtml(t("btn_pending"))}</span>`;
            } else if (u.friendship_status === "pending_received") {
              friendBtn = `<button type="button" class="btn btn-gold btn-xs" data-accept-friend="${u.id}">Accept</button>`;
            } else {
              friendBtn = `<button type="button" class="btn btn-outline btn-xs" data-add-friend="${u.id}">${escapeHtml(t("btn_add_friend"))}</button>`;
            }
            return `
              <div class="discovery-item">
                <div style="display: flex; align-items: center; gap: 9px; min-width: 0; flex: 1;">
                  ${avatarHtml(u, "sm", true)}
                  <div class="discovery-item-info">
                    <a href="/profile.html?user=${u.id}" class="discovery-item-name" style="color: var(--text-primary); display: flex; align-items: center; gap: 5px;"><span>${escapeHtml(u.nickname)}</span>${rankBadgeHtml(u)}</a>
                    <div class="discovery-item-sub">${u.bio ? escapeHtml(u.bio.slice(0, 28)) : "Member"}</div>
                  </div>
                </div>
                <div style="display: flex; gap: 5px; flex-shrink: 0;">
                  ${friendBtn}
                  <a href="/messages.html?user=${u.id}" class="btn btn-ghost btn-xs" title="${escapeHtml(t("btn_secret_chat"))}">💬</a>
                </div>
              </div>
            `;
          })
          .join("");
      } catch (_e) {}
    }

    usersHost.addEventListener("click", async (e) => {
      const addBtn = e.target.closest("[data-add-friend]");
      if (addBtn) {
        const uid = Number(addBtn.dataset.addFriend);
        addBtn.disabled = true;
        try {
          await apiFetch(`/api/friends/request/${uid}`, { method: "POST" });
          showToast("Friend request sent!", "success");
          loadSuggestedUsers();
        } catch (err) {
          showToast(err.message, "error");
          addBtn.disabled = false;
        }
        return;
      }
      const accBtn = e.target.closest("[data-accept-friend]");
      if (accBtn) {
        const uid = Number(accBtn.dataset.acceptFriend);
        try {
          await apiFetch(`/api/friends/accept/${uid}`, { method: "POST" });
          showToast("Friend added!", "success");
          loadSuggestedUsers();
        } catch (err) {
          showToast(err.message, "error");
        }
      }
    });

    // Live WebSocket updates for Home Feed
    onWsEvent((evt) => {
      if (evt.type === "new_post" && evt.post) {
        if (evt.post.author && evt.post.author.id && state.blockedIds.has(evt.post.author.id)) return;
        if (document.getElementById(`post-${evt.post.id}`)) return;
        postsStore.unshift(evt.post);
        const empty = feedList.querySelector(".empty-state");
        if (empty) empty.remove();
        feedList.insertAdjacentHTML("afterbegin", renderPostCard(evt.post));
      } else if (evt.type === "post_updated") {
        const stored = postsStore.find((p) => p.id === evt.post_id);
        if (stored) {
          stored.content = evt.content;
          stored.updated_at = evt.updated_at;
        }
        const card = document.getElementById(`post-${evt.post_id}`);
        if (card) {
          const bodyContainer = card.querySelector(".post-body-container");
          if (bodyContainer && !bodyContainer.querySelector(".inline-edit-box")) {
            bodyContainer.innerHTML = `
              ${evt.content ? `<div class="post-body">${formatPostTextHtml(evt.content)}</div>` : ""}
              ${renderYouTubeEmbedsHtml(evt.content)}
            `;
          }
          const timeEl = card.querySelector(".post-time");
          if (timeEl && !timeEl.querySelector(".edited-tag")) {
            timeEl.insertAdjacentHTML("beforeend", ` <span class="edited-tag">${escapeHtml(t("post_edited_tag"))}</span>`);
          }
        }
      } else if (evt.type === "post_deleted") {
        const card = document.getElementById(`post-${evt.post_id}`);
        if (card) card.remove();
      } else if (evt.type === "post_liked") {
        const card = document.getElementById(`post-${evt.post_id}`);
        if (!card) return;
        const likeBtn = card.querySelector(`[data-like-post="${evt.post_id}"]`);
        const cnt = card.querySelector(".like-count");
        if (cnt) cnt.textContent = `(${evt.likes_count})`;
        if (likeBtn && state.user && evt.user_id === state.user.id) {
          likeBtn.classList.toggle("liked", Boolean(evt.liked));
        }
      } else if (evt.type === "new_comment" && evt.comment) {
        if (evt.comment.author && state.blockedIds.has(evt.comment.author.id)) return;
        const listEl = feedList.querySelector(`[data-comments-list="${evt.post_id}"]`);
        if (listEl && !listEl.querySelector(`[data-comment-id="${evt.comment.id}"]`)) {
          listEl.insertAdjacentHTML("beforeend", renderCommentHtml(evt.comment));
          const cnt = feedList.querySelector(`[data-focus-comment="${evt.post_id}"] .comment-count`);
          if (cnt) cnt.textContent = `(${listEl.querySelectorAll(".comment-item").length})`;
        }
      } else if (evt.type === "comment_updated" && evt.comment) {
        const item = feedList.querySelector(`[data-comment-id="${evt.comment.id}"]`);
        if (item && !item.querySelector("[data-edit-comment-form]")) {
          item.outerHTML = renderCommentHtml(evt.comment);
        }
      } else if (evt.type === "poll_updated" && evt.poll) {
        const card = document.getElementById(`post-${evt.post_id}`);
        if (!card) return;
        const stored = postsStore.find((p) => p.id === evt.post_id);
        let myVoteId = stored && stored.poll ? stored.poll.user_vote_option_id : null;
        if (state.user && evt.voter_id === state.user.id) {
          myVoteId = evt.option_id;
        }
        evt.poll.user_vote_option_id = myVoteId;
        if (stored) stored.poll = evt.poll;
        const box = card.querySelector(".poll-box");
        if (box) box.outerHTML = renderPollHtml(evt.poll, evt.post_id);
      } else if (evt.type === "group_updated") {
        loadDiscoveryGroups();
      } else if (evt.type === "user_nuked") {
        loadFeed();
        loadSuggestedUsers();
        loadDiscoveryGroups();
      } else if (evt.type === "friend_update" || evt.type === "block_updated" || evt.type === "user_updated") {
        loadSuggestedUsers();
        if (evt.type === "block_updated") loadFeed();
      }
    });

    await Promise.all([loadFeed(), loadDiscoveryGroups(), loadSuggestedUsers()]);
  }

  // -------------------------------------------------------------------------
  // Page 3: Secret Chats Messenger (messages.html)
  // -------------------------------------------------------------------------
  async function initMessagesPage() {
    if (!(await ensureAuthenticatedSession())) return;

    const convSearch = document.getElementById("conv-search-input");
    const convList = document.getElementById("conv-list");
    const emptyState = document.getElementById("chat-empty-state");
    const activeView = document.getElementById("chat-active-view");
    const peerAvatar = document.getElementById("chat-peer-avatar");
    const peerName = document.getElementById("chat-peer-name");
    const peerStatus = document.getElementById("chat-peer-status");
    const disappearingToggle = document.getElementById("chat-disappearing-toggle");
    const disappearingState = document.getElementById("chat-disappearing-state");
    const clearChatBtn = document.getElementById("chat-clear-btn");
    const blockBtn = document.getElementById("chat-block-btn");
    const blockedBanner = document.getElementById("chat-blocked-banner");
    const messagesBox = document.getElementById("chat-messages");
    const typingBar = document.getElementById("chat-typing-bar");
    const typingText = document.getElementById("chat-typing-text");
    const imageInput = document.getElementById("chat-image-input");
    const imageBtn = document.getElementById("chat-image-btn");
    const imagePreview = document.getElementById("chat-image-preview");
    const imageImg = document.getElementById("chat-image-img");
    const imageInfo = document.getElementById("chat-image-info");
    const imageRemove = document.getElementById("chat-image-remove");
    const replyPreview = document.getElementById("chat-reply-preview");
    const replyAuthorEl = document.getElementById("chat-reply-author");
    const replySnippetEl = document.getElementById("chat-reply-snippet");
    const replyCancelBtn = document.getElementById("chat-reply-cancel");
    const voiceBtn = document.getElementById("chat-voice-btn");
    const recordingBar = document.getElementById("chat-recording-bar");
    const recordingTimer = document.getElementById("chat-recording-timer");
    const voiceSendBtn = document.getElementById("chat-voice-send-btn");
    const voiceCancelBtn = document.getElementById("chat-voice-cancel-btn");
    const composerForm = document.getElementById("chat-composer-form");
    const chatInput = document.getElementById("chat-input");
    const chatSendBtn = document.getElementById("chat-send-btn");
    attachEmoji(
      document.getElementById("chat-emoji-btn"),
      chatInput,
      document.getElementById("chat-emoji-picker")
    );

    let conversations = [];
    let activePeer = null;
    let currentMessages = [];
    let replyTarget = null;
    let disappearingEnabled = false;
    let isBlockedAny = false;
    let isBlockedByMe = false;
    let attachedFile = null;
    let typingHideTimer = null;
    let lastTypingSentAt = 0;
    let stopTypingTimer = null;

    function setReplyTarget(msg) {
      replyTarget = msg || null;
      if (!replyPreview) return;
      if (!msg) {
        replyPreview.classList.add("hidden");
        return;
      }
      const isMine = state.user && msg.sender_id === state.user.id;
      const authorName = isMine ? state.user.nickname : (activePeer ? activePeer.nickname : "Member");
      let snippet = msg.content || "";
      if (!snippet) {
        if (msg.audio_url) snippet = "🎤 Voice Note";
        else if (msg.image_url) snippet = "📷 Photo";
      }
      replyAuthorEl.textContent = `Replying to ${authorName}`;
      replySnippetEl.textContent = snippet;
      replyPreview.classList.remove("hidden");
      chatInput.focus();
    }

    if (replyCancelBtn) {
      replyCancelBtn.addEventListener("click", () => setReplyTarget(null));
    }

    async function dispatchDirectMessage({ content = "", image_url = null, audio_url = null }) {
      if (!activePeer || isBlockedAny) return;
      const reply_to_id = replyTarget ? replyTarget.id : null;
      sendWs({ type: "typing", peer_id: activePeer.id, is_typing: false });
      const sentViaWs = sendWs({
        type: "send_dm",
        peer_id: activePeer.id,
        content,
        image_url,
        audio_url,
        reply_to_id,
        is_disappearing: disappearingEnabled,
      });
      if (!sentViaWs) {
        await apiFetch(`/api/messages/${activePeer.id}`, {
          method: "POST",
          body: JSON.stringify({
            content,
            image_url,
            audio_url,
            reply_to_id,
            is_disappearing: disappearingEnabled,
          }),
        });
      }
      setReplyTarget(null);
    }

    const dmVoiceController = createVoiceRecorderController({
      voiceBtn,
      recordingBar,
      timerEl: recordingTimer,
      sendBtn: voiceSendBtn,
      cancelBtn: voiceCancelBtn,
      canRecord: () => Boolean(activePeer && !isBlockedAny),
      onAudioUploaded: async (audioUrl) => {
        await dispatchDirectMessage({ audio_url: audioUrl });
      },
    });

    function renderConversations() {
      const query = (convSearch.value || "").trim().toLowerCase();
      const filtered = conversations.filter((c) =>
        c.peer.nickname.toLowerCase().includes(query)
      );
      if (!filtered.length) {
        convList.innerHTML = `<div class="empty-state">${escapeHtml(t("messenger_empty_list"))}</div>`;
        return;
      }
      convList.innerHTML = filtered
        .map((c) => {
          const isActive = activePeer && activePeer.id === c.peer.id;
          let preview = "Start a secret chat...";
          if (c.last_message) {
            if (c.last_message.content) preview = c.last_message.content;
            else if (c.last_message.audio_url) preview = "🎤 Voice Note";
            else if (c.last_message.image_url) preview = "📷 Image";
          }
          const unreadBadge =
            c.unread_count > 0
              ? `<span class="badge-red">${c.unread_count}</span>`
              : "";
          return `
            <div class="conv-item ${isActive ? "active" : ""}" data-conv-peer="${c.peer.id}">
              ${avatarHtml(c.peer, "", true)}
              <div class="conv-meta">
                <div class="conv-top-row">
                  <span class="conv-name">${escapeHtml(c.peer.nickname)}</span>
                  ${unreadBadge}
                </div>
                <div class="conv-preview">${escapeHtml(preview)}</div>
              </div>
            </div>
          `;
        })
        .join("");
    }

    function renderMessageRow(msg) {
      const isMine = state.user && msg.sender_id === state.user.id;
      const timerHtml = msg.is_disappearing && msg.expires_at
        ? `<span class="disappearing-timer" data-expires-at="${escapeHtml(msg.expires_at)}">⏱ ${msg.remaining_seconds ?? 30}s</span>`
        : "";
      const sender = isMine ? state.user : activePeer;
      return `
        <div class="msg-row ${isMine ? "mine" : "theirs"}" data-dm-id="${msg.id}">
          ${avatarHtml(sender, "chat", false)}
          <div class="msg-content">
            <div class="msg-bubble">
              ${renderReplyQuoteHtml(msg.reply_to)}
              ${msg.content ? `<div>${escapeHtml(msg.content)}</div>` : ""}
              ${msg.image_url ? `<img src="${escapeHtml(msg.image_url)}" alt="Shared image" data-lightbox-src="${escapeHtml(msg.image_url)}" />` : ""}
              ${renderAudioPlayerHtml(msg.audio_url)}
            </div>
            <div class="msg-meta">
              <span>${escapeHtml(formatTime(msg.created_at))}</span>
              ${timerHtml}
              <button type="button" class="btn-micro" data-reply-dm="${msg.id}">↩ ${escapeHtml(t("chat_reply_btn"))}</button>
            </div>
          </div>
        </div>
      `;
    }

    function updatePeerStatusDisplay() {
      if (!activePeer) return;
      const online = isUserOnline(activePeer);
      peerStatus.textContent = online ? t("online") : t("offline");
      peerStatus.style.color = online ? "var(--online)" : "var(--text-muted)";
    }

    function updateDisappearingUi() {
      disappearingToggle.classList.toggle("active", disappearingEnabled);
      disappearingState.textContent = disappearingEnabled ? "ON" : "OFF";
    }

    function updateBlockUi() {
      blockedBanner.classList.toggle("hidden", !isBlockedAny);
      chatInput.disabled = isBlockedAny;
      chatSendBtn.disabled = isBlockedAny;
      imageBtn.disabled = isBlockedAny;
      if (voiceBtn) voiceBtn.disabled = isBlockedAny;
      blockBtn.textContent = isBlockedByMe ? t("btn_unblock_user") : t("btn_block_user");
    }

    async function loadConversations() {
      try {
        const data = await apiFetch("/api/messages/conversations");
        conversations = data.conversations || [];
        renderConversations();
      } catch (err) {
        convList.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
      }
    }

    async function openConversation(peerId) {
      dmVoiceController.cancel();
      setReplyTarget(null);
      try {
        const data = await apiFetch(`/api/messages/${peerId}`);
        activePeer = data.peer;
        currentMessages = data.messages || [];
        state.activeDmPeerId = peerId;
        disappearingEnabled = Boolean(data.disappearing_enabled);
        isBlockedByMe = Boolean(data.is_blocked);
        isBlockedAny = Boolean(data.is_blocked || data.blocked_by_peer);

        // Ensure peer exists in conversation list even if 0 messages so far
        const existingConv = conversations.find((c) => c.peer.id === peerId);
        if (!existingConv) {
          conversations.unshift({
            peer: activePeer,
            last_message: currentMessages.length ? currentMessages[currentMessages.length - 1] : null,
            unread_count: 0,
            disappearing_enabled: disappearingEnabled,
          });
        } else {
          state.unreadMessages = Math.max(0, state.unreadMessages - existingConv.unread_count);
          existingConv.unread_count = 0;
          updateBadgeCounters();
        }
        renderConversations();

        emptyState.classList.add("hidden");
        activeView.classList.remove("hidden");
        peerAvatar.innerHTML = avatarHtml(activePeer, "sm", true);
        peerName.textContent = activePeer.nickname;
        peerName.href = `/profile.html?user=${activePeer.id}`;
        updatePeerStatusDisplay();
        updateDisappearingUi();
        updateBlockUi();

        typingBar.classList.add("hidden");
        if (!currentMessages.length) {
          messagesBox.innerHTML = `<div class="empty-state">${escapeHtml(t("messenger_no_messages"))}</div>`;
        } else {
          messagesBox.innerHTML = currentMessages.map(renderMessageRow).join("");
          initAudioPlayers(messagesBox);
          messagesBox.scrollTop = messagesBox.scrollHeight;
        }
      } catch (err) {
        showToast(err.message, "error");
      }
    }

    // Live 1-second disappearing timer countdown on DOM messages
    setInterval(() => {
      const now = Date.now();
      document.querySelectorAll("[data-expires-at]").forEach((el) => {
        const exp = new Date(el.dataset.expiresAt).getTime();
        const secs = Math.max(0, Math.ceil((exp - now) / 1000));
        el.textContent = `⏱ ${secs}s`;
        if (secs <= 0) {
          const row = el.closest("[data-dm-id]");
          if (row) row.remove();
        }
      });
    }, 1000);

    convSearch.addEventListener("input", renderConversations);

    convList.addEventListener("click", (e) => {
      const item = e.target.closest("[data-conv-peer]");
      if (!item) return;
      openConversation(Number(item.dataset.convPeer));
    });

    messagesBox.addEventListener("click", (e) => {
      const img = e.target.closest("[data-lightbox-src]");
      if (img) {
        openLightbox(img.dataset.lightboxSrc);
        return;
      }
      const replyBtn = e.target.closest("[data-reply-dm]");
      if (replyBtn) {
        const msgId = Number(replyBtn.dataset.replyDm);
        const found = currentMessages.find((m) => m.id === msgId);
        if (found) setReplyTarget(found);
        return;
      }
      const jump = e.target.closest("[data-jump-msg]");
      if (jump && jump.dataset.jumpMsg) {
        const row = messagesBox.querySelector(`[data-dm-id="${jump.dataset.jumpMsg}"]`);
        if (row) {
          row.scrollIntoView({ behavior: "smooth", block: "center" });
          row.classList.add("highlight-pulse");
          setTimeout(() => row.classList.remove("highlight-pulse"), 1800);
        }
      }
    });

    imageBtn.addEventListener("click", () => imageInput.click());
    imageInput.addEventListener("change", async () => {
      const file = imageInput.files && imageInput.files[0];
      if (!file) return;
      try {
        const preview = await compressImage(file, 1280);
        attachedFile = file;
        imageImg.src = preview.previewUrl;
        imageInfo.textContent = `Compressed: ${formatBytes(preview.compressedSize)} (from ${formatBytes(preview.originalSize)})`;
        imagePreview.classList.remove("hidden");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
    imageRemove.addEventListener("click", () => {
      attachedFile = null;
      imageInput.value = "";
      imagePreview.classList.add("hidden");
    });

    chatInput.addEventListener("input", () => {
      if (!activePeer || isBlockedAny) return;
      const now = Date.now();
      if (now - lastTypingSentAt > 1400) {
        lastTypingSentAt = now;
        sendWs({ type: "typing", peer_id: activePeer.id, is_typing: true });
      }
      if (stopTypingTimer) clearTimeout(stopTypingTimer);
      stopTypingTimer = setTimeout(() => {
        if (activePeer) {
          sendWs({ type: "typing", peer_id: activePeer.id, is_typing: false });
        }
      }, 2200);
    });

    composerForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!activePeer || isBlockedAny) return;
      const content = chatInput.value.trim();
      if (!content && !attachedFile) return;

      chatSendBtn.disabled = true;
      try {
        let imageUrl = null;
        if (attachedFile) {
          const uploaded = await uploadCompressedImage(attachedFile, 1280);
          imageUrl = uploaded.url;
        }
        await dispatchDirectMessage({ content, image_url: imageUrl });

        chatInput.value = "";
        attachedFile = null;
        imageInput.value = "";
        imagePreview.classList.add("hidden");
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        chatSendBtn.disabled = false;
      }
    });

    disappearingToggle.addEventListener("click", async () => {
      if (!activePeer) return;
      const next = !disappearingEnabled;
      try {
        await apiFetch(`/api/messages/${activePeer.id}/disappearing`, {
          method: "PUT",
          body: JSON.stringify({ enabled: next }),
        });
        disappearingEnabled = next;
        updateDisappearingUi();
        showToast(
          next ? "Disappearing messages (30s) enabled." : "Disappearing messages disabled.",
          "info"
        );
      } catch (err) {
        showToast(err.message, "error");
      }
    });

    clearChatBtn.addEventListener("click", async () => {
      if (!activePeer) return;
      const ok = await showConfirmModal(
        t("messenger_clear_confirm_title"),
        t("messenger_clear_confirm_body")
      );
      if (!ok) return;
      try {
        await apiFetch(`/api/messages/${activePeer.id}`, { method: "DELETE" });
        messagesBox.innerHTML = `<div class="empty-state">${escapeHtml(t("messenger_no_messages"))}</div>`;
        showToast("Chat history wiped.", "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    });

    blockBtn.addEventListener("click", async () => {
      if (!activePeer) return;
      if (isBlockedByMe) {
        try {
          await apiFetch(`/api/users/${activePeer.id}/block`, { method: "DELETE" });
          isBlockedByMe = false;
          isBlockedAny = false;
          updateBlockUi();
          showToast(`Unblocked ${activePeer.nickname}.`, "success");
        } catch (err) {
          showToast(err.message, "error");
        }
      } else {
        const ok = await showConfirmModal(
          `Block ${activePeer.nickname}?`,
          "They will no longer be able to message you or see your interactions."
        );
        if (!ok) return;
        try {
          await apiFetch(`/api/users/${activePeer.id}/block`, { method: "POST" });
          isBlockedByMe = true;
          isBlockedAny = true;
          updateBlockUi();
          showToast(`Blocked ${activePeer.nickname}.`, "success");
        } catch (err) {
          showToast(err.message, "error");
        }
      }
    });

    // Real-time Messenger WS Events
    onWsEvent((evt) => {
      if (evt.type === "new_dm" && evt.message) {
        const msg = evt.message;
        const peerObj =
          state.user && msg.sender_id === state.user.id ? evt.receiver : evt.sender;
        if (!peerObj) return;

        let conv = conversations.find((c) => c.peer.id === peerObj.id);
        if (!conv) {
          conv = {
            peer: peerObj,
            last_message: msg,
            unread_count: 0,
            disappearing_enabled: msg.is_disappearing,
          };
          conversations.unshift(conv);
        } else {
          conv.last_message = msg;
          // Move to top
          conversations = [conv, ...conversations.filter((c) => c.peer.id !== peerObj.id)];
        }

        const isCurrentChat = activePeer && activePeer.id === peerObj.id;
        if (!isCurrentChat && state.user && msg.receiver_id === state.user.id) {
          conv.unread_count = (conv.unread_count || 0) + 1;
        }
        renderConversations();

        if (isCurrentChat) {
          const empty = messagesBox.querySelector(".empty-state");
          if (empty) empty.remove();
          if (!currentMessages.some((m) => m.id === msg.id)) {
            currentMessages.push(msg);
          }
          if (!messagesBox.querySelector(`[data-dm-id="${msg.id}"]`)) {
            messagesBox.insertAdjacentHTML("beforeend", renderMessageRow(msg));
            initAudioPlayers(messagesBox);
            messagesBox.scrollTop = messagesBox.scrollHeight;
          }
          if (state.user && msg.sender_id === activePeer.id) {
            typingBar.classList.add("hidden");
            // Mark read quietly
            apiFetch(`/api/messages/${activePeer.id}`).catch(() => {});
          }
        }
      } else if (evt.type === "typing") {
        if (activePeer && evt.user_id === activePeer.id) {
          if (evt.is_typing) {
            typingText.textContent = `${activePeer.nickname} ${t("messenger_typing")}`;
            typingBar.classList.remove("hidden");
            if (typingHideTimer) clearTimeout(typingHideTimer);
            typingHideTimer = setTimeout(() => typingBar.classList.add("hidden"), 3500);
          } else {
            typingBar.classList.add("hidden");
          }
        }
      } else if (evt.type === "disappearing_toggled") {
        if (
          activePeer &&
          ((evt.peer_a === activePeer.id && evt.peer_b === state.user.id) ||
            (evt.peer_b === activePeer.id && evt.peer_a === state.user.id))
        ) {
          disappearingEnabled = Boolean(evt.enabled);
          updateDisappearingUi();
        }
      } else if (evt.type === "chat_cleared") {
        if (
          activePeer &&
          ((evt.peer_a === activePeer.id && evt.peer_b === state.user.id) ||
            (evt.peer_b === activePeer.id && evt.peer_a === state.user.id))
        ) {
          messagesBox.innerHTML = `<div class="empty-state">${escapeHtml(t("messenger_no_messages"))}</div>`;
        }
        loadConversations();
      } else if (evt.type === "messages_expired" && Array.isArray(evt.message_ids)) {
        evt.message_ids.forEach((id) => {
          const el = messagesBox.querySelector(`[data-dm-id="${id}"]`);
          if (el) el.remove();
        });
        loadConversations();
      } else if (evt.type === "user_status") {
        if (activePeer && evt.user_id === activePeer.id) {
          activePeer.online = evt.online;
          updatePeerStatusDisplay();
        }
      }
    });

    await loadConversations();
    const params = new URLSearchParams(window.location.search);
    const targetUserId = Number(params.get("user"));
    if (targetUserId && state.user && targetUserId !== state.user.id) {
      await openConversation(targetUserId);
    }
  }

  // -------------------------------------------------------------------------
  // Page 4: Groups (groups.html)
  // -------------------------------------------------------------------------
  async function initGroupsPage() {
    if (!(await ensureAuthenticatedSession())) return;

    const directoryView = document.getElementById("groups-directory-view");
    const workspaceView = document.getElementById("group-workspace-view");
    const groupsGrid = document.getElementById("groups-grid");
    const searchInput = document.getElementById("groups-search-input");

    const openCreateBtn = document.getElementById("open-create-group-btn");
    const createModal = document.getElementById("create-group-modal");
    const createForm = document.getElementById("create-group-form");
    const createCloseBtn = document.getElementById("create-group-close-btn");
    const createCancelBtn = document.getElementById("create-group-cancel-btn");
    const groupCoverInput = document.getElementById("group-cover-input");
    const groupCoverPreview = document.getElementById("group-cover-preview");
    const groupCoverImg = document.getElementById("group-cover-img");

    const backBtn = document.getElementById("group-back-btn");
    const wsBanner = document.getElementById("group-ws-banner");
    const wsName = document.getElementById("group-ws-name");
    const wsTypeBadge = document.getElementById("group-ws-type-badge");
    const wsDesc = document.getElementById("group-ws-desc");
    const wsMeta = document.getElementById("group-ws-meta");
    const wsActions = document.getElementById("group-ws-actions");
    const lockedBox = document.getElementById("group-locked-box");
    const lockedAction = document.getElementById("group-locked-action");
    const accessibleBox = document.getElementById("group-accessible-box");

    const tabBtnManage = document.getElementById("group-tab-btn-manage");
    const manageReqBadge = document.getElementById("group-manage-req-badge");
    const tabChat = document.getElementById("group-tab-chat");
    const tabMembers = document.getElementById("group-tab-members");
    const tabManage = document.getElementById("group-tab-manage");

    const groupMsgsList = document.getElementById("group-messages-list");
    const pinnedBanner = document.getElementById("group-pinned-banner");
    const pinnedJump = document.getElementById("group-pinned-jump");
    const pinnedAuthorEl = document.getElementById("group-pinned-author");
    const pinnedSnippetEl = document.getElementById("group-pinned-snippet");
    const unpinBtn = document.getElementById("group-unpin-btn");
    const groupTypingBar = document.getElementById("group-typing-bar");
    const groupTypingText = document.getElementById("group-typing-text");
    const groupImageInput = document.getElementById("group-image-input");
    const groupImageBtn = document.getElementById("group-image-btn");
    const groupImagePreview = document.getElementById("group-image-preview");
    const groupImageImg = document.getElementById("group-image-img");
    const groupImageInfo = document.getElementById("group-image-info");
    const groupImageRemove = document.getElementById("group-image-remove");
    const groupReplyPreview = document.getElementById("group-reply-preview");
    const groupReplyAuthorEl = document.getElementById("group-reply-author");
    const groupReplySnippetEl = document.getElementById("group-reply-snippet");
    const groupReplyCancelBtn = document.getElementById("group-reply-cancel");
    const groupVoiceBtn = document.getElementById("group-voice-btn");
    const groupRecordingBar = document.getElementById("group-recording-bar");
    const groupRecordingTimer = document.getElementById("group-recording-timer");
    const groupVoiceSendBtn = document.getElementById("group-voice-send-btn");
    const groupVoiceCancelBtn = document.getElementById("group-voice-cancel-btn");
    const groupChatForm = document.getElementById("group-chat-form");
    const groupChatInput = document.getElementById("group-chat-input");
    const groupChatSendBtn = document.getElementById("group-chat-send-btn");
    attachEmoji(
      document.getElementById("group-chat-emoji-btn"),
      groupChatInput,
      document.getElementById("group-chat-emoji-picker")
    );

    const membersListEl = document.getElementById("group-members-list");
    const pendingReqsEl = document.getElementById("group-pending-requests-list");
    const manageMembersEl = document.getElementById("group-manage-members-list");

    let allGroups = [];
    let currentFilter = "all";
    let activeGroupId = null;
    let activeGroupDetail = null;
    let currentGroupMessages = [];
    let groupReplyTarget = null;
    let currentPinnedMessage = null;
    let coverFile = null;
    let chatFile = null;
    let lastGroupTypingSent = 0;
    let groupTypingTimer = null;

    function isGroupModerator() {
      const g = activeGroupDetail && activeGroupDetail.group;
      return Boolean(g && g.my_status === "approved" && (g.my_role === "owner" || g.my_role === "admin"));
    }

    function setGroupReplyTarget(msg) {
      groupReplyTarget = msg || null;
      if (!groupReplyPreview) return;
      if (!msg) {
        groupReplyPreview.classList.add("hidden");
        return;
      }
      let snippet = msg.content || "";
      if (!snippet) {
        if (msg.audio_url) snippet = "🎤 Voice Note";
        else if (msg.image_url) snippet = "📷 Photo";
      }
      groupReplyAuthorEl.textContent = `Replying to ${msg.author ? msg.author.nickname : "Member"}`;
      groupReplySnippetEl.textContent = snippet;
      groupReplyPreview.classList.remove("hidden");
      groupChatInput.focus();
    }

    if (groupReplyCancelBtn) {
      groupReplyCancelBtn.addEventListener("click", () => setGroupReplyTarget(null));
    }

    function renderPinnedBanner(pinnedMsg) {
      currentPinnedMessage = pinnedMsg || null;
      if (!pinnedBanner) return;
      if (!pinnedMsg) {
        pinnedBanner.classList.add("hidden");
        return;
      }
      const authorName = pinnedMsg.author ? pinnedMsg.author.nickname : "Admin";
      let snippet = pinnedMsg.content || "";
      if (!snippet) {
        if (pinnedMsg.audio_url) snippet = "🎤 Voice Note";
        else if (pinnedMsg.image_url) snippet = "📷 Photo";
      }
      pinnedAuthorEl.textContent = `${authorName}: `;
      pinnedSnippetEl.textContent = snippet;
      unpinBtn.classList.toggle("hidden", !isGroupModerator());
      pinnedBanner.classList.remove("hidden");
    }

    if (pinnedJump) {
      pinnedJump.addEventListener("click", () => {
        if (!currentPinnedMessage) return;
        const row = groupMsgsList.querySelector(`[data-group-msg-id="${currentPinnedMessage.id}"]`);
        if (row) {
          row.scrollIntoView({ behavior: "smooth", block: "center" });
          row.classList.add("highlight-pulse");
          setTimeout(() => row.classList.remove("highlight-pulse"), 1800);
        }
      });
    }

    if (unpinBtn) {
      unpinBtn.addEventListener("click", async () => {
        if (!activeGroupId) return;
        try {
          await apiFetch(`/api/groups/${activeGroupId}/pin`, { method: "DELETE" });
          renderPinnedBanner(null);
          showToast("Pinned announcement cleared.", "info");
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    }

    async function dispatchGroupMessage({ content = "", image_url = null, audio_url = null }) {
      if (!activeGroupId) return;
      const reply_to_id = groupReplyTarget ? groupReplyTarget.id : null;
      const sentWs = sendWs({
        type: "send_group_message",
        group_id: activeGroupId,
        content,
        image_url,
        audio_url,
        reply_to_id,
      });
      if (!sentWs) {
        await apiFetch(`/api/groups/${activeGroupId}/messages`, {
          method: "POST",
          body: JSON.stringify({ content, image_url, audio_url, reply_to_id }),
        });
      }
      setGroupReplyTarget(null);
    }

    const groupVoiceController = createVoiceRecorderController({
      voiceBtn: groupVoiceBtn,
      recordingBar: groupRecordingBar,
      timerEl: groupRecordingTimer,
      sendBtn: groupVoiceSendBtn,
      cancelBtn: groupVoiceCancelBtn,
      canRecord: () => Boolean(activeGroupId),
      onAudioUploaded: async (audioUrl) => {
        await dispatchGroupMessage({ audio_url: audioUrl });
      },
    });

    function renderGroupsDirectory() {
      const q = (searchInput.value || "").trim().toLowerCase();
      const filtered = allGroups.filter((g) => {
        if (currentFilter === "mine" && g.my_status !== "approved") return false;
        if (currentFilter === "public" && g.group_type !== "public") return false;
        if (currentFilter === "private" && g.group_type !== "private") return false;
        if (q && !g.name.toLowerCase().includes(q) && !(g.description || "").toLowerCase().includes(q)) {
          return false;
        }
        return true;
      });

      if (!filtered.length) {
        groupsGrid.innerHTML = `<div class="card empty-state" style="grid-column: 1 / -1;">${escapeHtml(t("groups_empty"))}</div>`;
        return;
      }

      groupsGrid.innerHTML = filtered
        .map((g) => {
          const cover = g.cover_image_url
            ? `<img src="${escapeHtml(g.cover_image_url)}" alt="${escapeHtml(g.name)}" />`
            : "";
          let btnHtml = "";
          if (g.my_status === "approved") {
            btnHtml = `<button type="button" class="btn btn-gold btn-sm" data-enter-group="${g.id}">${escapeHtml(t("groups_btn_enter_chat"))}</button>`;
          } else if (g.my_status === "pending") {
            btnHtml = `<button type="button" class="btn btn-ghost btn-sm" disabled>${escapeHtml(t("btn_pending"))}</button>`;
          } else if (g.group_type === "public") {
            btnHtml = `<button type="button" class="btn btn-gold btn-sm" data-join-group="${g.id}">${escapeHtml(t("btn_join"))}</button>`;
          } else {
            btnHtml = `<button type="button" class="btn btn-outline btn-sm" data-request-group="${g.id}">${escapeHtml(t("groups_btn_request_join"))}</button>`;
          }

          return `
            <article class="card group-card">
              <div class="group-cover">
                ${cover}
                <span class="group-cover-badge badge ${g.group_type === "public" ? "badge-gold" : "badge-dark"}">
                  ${g.group_type === "public" ? escapeHtml(t("public_badge")) : escapeHtml(t("private_badge"))}
                </span>
              </div>
              <div class="group-card-body">
                <h3 style="margin: 0; font-size: 1.06rem; color: var(--text-primary);">${escapeHtml(g.name)}</h3>
                <p style="margin: 0; font-size: 0.85rem; color: var(--text-secondary);">
                  ${escapeHtml(g.description || "No description provided.")}
                </p>
                <div class="group-card-footer">
                  <span style="font-size: 0.78rem; color: var(--text-muted);">${g.member_count} members</span>
                  <div style="display: flex; gap: 6px;">
                    ${g.group_type === "private" && g.my_status !== "approved" ? "" : `<button type="button" class="btn btn-ghost btn-sm" data-view-group="${g.id}">${escapeHtml(t("btn_open"))}</button>`}
                    ${btnHtml}
                  </div>
                </div>
              </div>
            </article>
          `;
        })
        .join("");
    }

    async function loadGroups() {
      try {
        const data = await apiFetch("/api/groups");
        allGroups = data.groups || [];
        renderGroupsDirectory();
      } catch (err) {
        groupsGrid.innerHTML = `<div class="card empty-state">${escapeHtml(err.message)}</div>`;
      }
    }

    function renderGroupMessage(msg) {
      const isMine = state.user && msg.author.id === state.user.id;
      const pinAction = isGroupModerator()
        ? `<button type="button" class="btn-micro" data-pin-group-msg="${msg.id}">📌 ${escapeHtml(t("groups_pin_btn"))}</button>`
        : "";
      return `
        <div class="msg-row ${isMine ? "mine" : "theirs"}" data-group-msg-id="${msg.id}">
          ${avatarHtml(msg.author, "chat", false)}
          <div class="msg-content">
            ${!isMine ? `<div class="msg-sender">${escapeHtml(msg.author.nickname)} ${rankBadgeHtml(msg.author)}</div>` : ""}
            <div class="msg-bubble">
              ${renderReplyQuoteHtml(msg.reply_to)}
              ${msg.content ? `<div>${escapeHtml(msg.content)}</div>` : ""}
              ${msg.image_url ? `<img src="${escapeHtml(msg.image_url)}" alt="Image" data-lightbox-src="${escapeHtml(msg.image_url)}" />` : ""}
              ${renderAudioPlayerHtml(msg.audio_url)}
            </div>
            <div class="msg-meta">
              <span>${escapeHtml(formatTime(msg.created_at))}</span>
              <button type="button" class="btn-micro" data-reply-group-msg="${msg.id}">↩ ${escapeHtml(t("chat_reply_btn"))}</button>
              ${pinAction}
            </div>
          </div>
        </div>
      `;
    }

    function renderWorkspace(data) {
      activeGroupDetail = data;
      const g = data.group;
      wsBanner.innerHTML = g.cover_image_url
        ? `<img src="${escapeHtml(g.cover_image_url)}" alt="${escapeHtml(g.name)}" />`
        : "";
      wsName.textContent = g.name;
      wsTypeBadge.textContent = g.group_type === "public" ? t("public_badge") : t("private_badge");
      wsTypeBadge.className = `badge ${g.group_type === "public" ? "badge-gold" : "badge-dark"}`;
      wsDesc.textContent = g.description || "";
      wsMeta.textContent = `${g.member_count} members • Owner: ${g.owner_nickname}`;

      wsActions.innerHTML = "";
      if (g.my_status === "approved" && g.my_role !== "owner") {
        wsActions.innerHTML = `<button type="button" id="ws-leave-btn" class="btn btn-danger btn-xs">${escapeHtml(t("groups_btn_leave"))}</button>`;
        document.getElementById("ws-leave-btn").addEventListener("click", async () => {
          try {
            await apiFetch(`/api/groups/${g.id}/leave`, { method: "POST" });
            showToast("Left group.", "info");
            closeWorkspace();
          } catch (err) {
            showToast(err.message, "error");
          }
        });
      }

      if (!data.can_access) {
        accessibleBox.classList.add("hidden");
        lockedBox.classList.remove("hidden");
        if (g.my_status === "pending") {
          lockedAction.innerHTML = `<button type="button" class="btn btn-ghost" disabled>${escapeHtml(t("btn_pending"))}</button>`;
        } else if (g.group_type === "public") {
          lockedAction.innerHTML = `<button type="button" id="ws-join-btn" class="btn btn-gold">${escapeHtml(t("btn_join"))}</button>`;
        } else {
          lockedAction.innerHTML = `<button type="button" id="ws-join-btn" class="btn btn-gold">${escapeHtml(t("groups_btn_request_join"))}</button>`;
        }
        const joinBtn = document.getElementById("ws-join-btn");
        if (joinBtn) {
          joinBtn.addEventListener("click", async () => {
            await apiFetch(`/api/groups/${g.id}/join`, { method: "POST" });
            openGroupWorkspace(g.id);
          });
        }
        return;
      }

      lockedBox.classList.add("hidden");
      accessibleBox.classList.remove("hidden");

      renderPinnedBanner(data.pinned_message || null);
      currentGroupMessages = data.messages || [];

      // Chat messages
      if (!currentGroupMessages.length) {
        groupMsgsList.innerHTML = `<div class="empty-state">${escapeHtml(t("messenger_no_messages"))}</div>`;
      } else {
        groupMsgsList.innerHTML = currentGroupMessages.map(renderGroupMessage).join("");
        initAudioPlayers(groupMsgsList);
        groupMsgsList.scrollTop = groupMsgsList.scrollHeight;
      }

      // Members tab
      membersListEl.innerHTML = (data.members || [])
        .map((m) => {
          const u = m.user;
          const roleClass = m.role === "owner" || m.role === "admin" ? "badge-gold" : "badge-dark";
          const isMe = state.user && u.id === state.user.id;
          return `
            <div class="connection-card">
              <div style="display: flex; align-items: center; gap: 10px; min-width: 0;">
                ${avatarHtml(u, "sm", true)}
                <div style="min-width: 0;">
                  <a href="/profile.html?user=${u.id}" style="font-weight: 700; color: var(--text-primary); display: flex; align-items: center; gap: 5px; flex-wrap: wrap;"><span>${escapeHtml(u.nickname)}</span>${rankBadgeHtml(u)}</a>
                  <span class="badge ${roleClass}">${escapeHtml(m.role)}</span>
                </div>
              </div>
              ${!isMe ? `<a href="/messages.html?user=${u.id}" class="btn btn-outline btn-xs">${escapeHtml(t("btn_secret_chat"))}</a>` : ""}
            </div>
          `;
        })
        .join("");

      // Manage tab visibility (Owner & Admins only)
      const isPrivileged = g.my_role === "owner" || g.my_role === "admin";
      tabBtnManage.classList.toggle("hidden", !isPrivileged);
      if (isPrivileged) {
        const pending = data.pending_requests || [];
        manageReqBadge.textContent = String(pending.length);
        manageReqBadge.classList.toggle("hidden", pending.length === 0);

        if (!pending.length) {
          pendingReqsEl.innerHTML = `<div class="empty-state" style="grid-column: 1/-1; padding: 16px;">${escapeHtml(t("groups_manage_no_requests"))}</div>`;
        } else {
          pendingReqsEl.innerHTML = pending
            .map((req) => {
              const u = req.user;
              return `
                <div class="connection-card">
                  <div style="display: flex; align-items: center; gap: 10px;">
                    ${avatarHtml(u, "sm", true)}
                    <strong>${escapeHtml(u.nickname)}</strong>
                  </div>
                  <div style="display: flex; gap: 6px;">
                    <button type="button" class="btn btn-gold btn-xs" data-approve-req="${u.id}">${escapeHtml(t("groups_btn_approve"))}</button>
                    <button type="button" class="btn btn-danger btn-xs" data-decline-req="${u.id}">${escapeHtml(t("groups_btn_decline"))}</button>
                  </div>
                </div>
              `;
            })
            .join("");
        }

        manageMembersEl.innerHTML = (data.members || [])
          .map((m) => {
            const u = m.user;
            const isTargetOwner = m.role === "owner";
            const isTargetAdmin = m.role === "admin";
            let controls = "";
            if (!isTargetOwner) {
              if (m.role === "member") {
                controls += `<button type="button" class="btn btn-outline btn-xs" data-promote-member="${u.id}">${escapeHtml(t("groups_btn_promote"))}</button>`;
              } else if (g.my_role === "owner" && isTargetAdmin) {
                controls += `<button type="button" class="btn btn-ghost btn-xs" data-demote-member="${u.id}">${escapeHtml(t("groups_btn_demote"))}</button>`;
              }
              if (g.my_role === "owner" || (g.my_role === "admin" && m.role === "member")) {
                controls += `<button type="button" class="btn btn-danger btn-xs" data-remove-member="${u.id}">${escapeHtml(t("groups_btn_remove"))}</button>`;
              }
            }
            return `
              <div class="connection-card">
                <div style="display: flex; align-items: center; gap: 10px;">
                  ${avatarHtml(u, "sm", true)}
                  <div>
                    <strong>${escapeHtml(u.nickname)}</strong>
                    <div><span class="badge ${m.role !== "member" ? "badge-gold" : "badge-dark"}">${escapeHtml(m.role)}</span></div>
                  </div>
                </div>
                <div style="display: flex; gap: 6px; flex-wrap: wrap;">${controls}</div>
              </div>
            `;
          })
          .join("");
      }
    }

    async function openGroupWorkspace(groupId) {
      groupVoiceController.cancel();
      setGroupReplyTarget(null);
      activeGroupId = groupId;
      directoryView.classList.add("hidden");
      workspaceView.classList.remove("hidden");
      try {
        const data = await apiFetch(`/api/groups/${groupId}`);
        renderWorkspace(data);
      } catch (err) {
        showToast(err.message, "error");
        closeWorkspace();
      }
    }

    function closeWorkspace() {
      groupVoiceController.cancel();
      setGroupReplyTarget(null);
      activeGroupId = null;
      activeGroupDetail = null;
      currentGroupMessages = [];
      workspaceView.classList.add("hidden");
      directoryView.classList.remove("hidden");
      loadGroups();
    }

    backBtn.addEventListener("click", closeWorkspace);

    // Filter tabs & search
    document.querySelectorAll("[data-group-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        currentFilter = btn.dataset.groupFilter;
        document.querySelectorAll("[data-group-filter]").forEach((b) => b.classList.toggle("active", b === btn));
        renderGroupsDirectory();
      });
    });
    searchInput.addEventListener("input", renderGroupsDirectory);

    // Directory action clicks
    groupsGrid.addEventListener("click", async (e) => {
      const enterBtn = e.target.closest("[data-enter-group],[data-view-group]");
      if (enterBtn) {
        const gid = Number(enterBtn.dataset.enterGroup || enterBtn.dataset.viewGroup);
        openGroupWorkspace(gid);
        return;
      }
      const joinBtn = e.target.closest("[data-join-group]");
      if (joinBtn) {
        const gid = Number(joinBtn.dataset.joinGroup);
        try {
          await apiFetch(`/api/groups/${gid}/join`, { method: "POST" });
          openGroupWorkspace(gid);
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }
      const reqBtn = e.target.closest("[data-request-group]");
      if (reqBtn) {
        const gid = Number(reqBtn.dataset.requestGroup);
        try {
          await apiFetch(`/api/groups/${gid}/join`, { method: "POST" });
          showToast("Join request sent!", "success");
          loadGroups();
        } catch (err) {
          showToast(err.message, "error");
        }
      }
    });

    // Workspace tabs switching
    document.querySelectorAll("[data-ws-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = btn.dataset.wsTab;
        document.querySelectorAll("[data-ws-tab]").forEach((b) => b.classList.toggle("active", b === btn));
        tabChat.classList.toggle("hidden", tab !== "chat");
        tabMembers.classList.toggle("hidden", tab !== "members");
        tabManage.classList.toggle("hidden", tab !== "manage");
      });
    });

    // Group Management actions
    tabManage.addEventListener("click", async (e) => {
      if (!activeGroupId) return;
      const appBtn = e.target.closest("[data-approve-req]");
      if (appBtn) {
        try {
          await apiFetch(`/api/groups/${activeGroupId}/requests/${appBtn.dataset.approveReq}/approve`, { method: "POST" });
          showToast("Member approved!", "success");
          openGroupWorkspace(activeGroupId);
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }
      const decBtn = e.target.closest("[data-decline-req]");
      if (decBtn) {
        try {
          await apiFetch(`/api/groups/${activeGroupId}/requests/${decBtn.dataset.declineReq}/decline`, { method: "POST" });
          openGroupWorkspace(activeGroupId);
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }
      const promBtn = e.target.closest("[data-promote-member]");
      if (promBtn) {
        try {
          await apiFetch(`/api/groups/${activeGroupId}/members/${promBtn.dataset.promoteMember}/promote`, { method: "POST" });
          showToast("Promoted to Admin!", "success");
          openGroupWorkspace(activeGroupId);
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }
      const demBtn = e.target.closest("[data-demote-member]");
      if (demBtn) {
        try {
          await apiFetch(`/api/groups/${activeGroupId}/members/${demBtn.dataset.demoteMember}/demote`, { method: "POST" });
          openGroupWorkspace(activeGroupId);
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }
      const remBtn = e.target.closest("[data-remove-member]");
      if (remBtn) {
        try {
          await apiFetch(`/api/groups/${activeGroupId}/members/${remBtn.dataset.removeMember}`, { method: "DELETE" });
          showToast("Member removed.", "info");
          openGroupWorkspace(activeGroupId);
        } catch (err) {
          showToast(err.message, "error");
        }
      }
    });

    // Group Chat
    groupMsgsList.addEventListener("click", async (e) => {
      const img = e.target.closest("[data-lightbox-src]");
      if (img) {
        openLightbox(img.dataset.lightboxSrc);
        return;
      }
      const replyBtn = e.target.closest("[data-reply-group-msg]");
      if (replyBtn) {
        const msgId = Number(replyBtn.dataset.replyGroupMsg);
        const found = currentGroupMessages.find((m) => m.id === msgId);
        if (found) setGroupReplyTarget(found);
        return;
      }
      const pinBtn = e.target.closest("[data-pin-group-msg]");
      if (pinBtn && activeGroupId) {
        const msgId = Number(pinBtn.dataset.pinGroupMsg);
        try {
          const res = await apiFetch(`/api/groups/${activeGroupId}/pin/${msgId}`, { method: "POST" });
          renderPinnedBanner(res.pinned_message || null);
          showToast("Message pinned to group!", "success");
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }
      const jump = e.target.closest("[data-jump-msg]");
      if (jump && jump.dataset.jumpMsg) {
        const row = groupMsgsList.querySelector(`[data-group-msg-id="${jump.dataset.jumpMsg}"]`);
        if (row) {
          row.scrollIntoView({ behavior: "smooth", block: "center" });
          row.classList.add("highlight-pulse");
          setTimeout(() => row.classList.remove("highlight-pulse"), 1800);
        }
      }
    });

    groupImageBtn.addEventListener("click", () => groupImageInput.click());
    groupImageInput.addEventListener("change", async () => {
      const file = groupImageInput.files && groupImageInput.files[0];
      if (!file) return;
      try {
        const preview = await compressImage(file, 1280);
        chatFile = file;
        groupImageImg.src = preview.previewUrl;
        groupImageInfo.textContent = `Compressed: ${formatBytes(preview.compressedSize)}`;
        groupImagePreview.classList.remove("hidden");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
    groupImageRemove.addEventListener("click", () => {
      chatFile = null;
      groupImageInput.value = "";
      groupImagePreview.classList.add("hidden");
    });

    groupChatInput.addEventListener("input", () => {
      if (!activeGroupId) return;
      const now = Date.now();
      if (now - lastGroupTypingSent > 1500) {
        lastGroupTypingSent = now;
        sendWs({ type: "group_typing", group_id: activeGroupId, is_typing: true });
      }
    });

    groupChatForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!activeGroupId) return;
      const content = groupChatInput.value.trim();
      if (!content && !chatFile) return;
      groupChatSendBtn.disabled = true;
      try {
        let imageUrl = null;
        if (chatFile) {
          const uploaded = await uploadCompressedImage(chatFile, 1280);
          imageUrl = uploaded.url;
        }
        await dispatchGroupMessage({ content, image_url: imageUrl });
        groupChatInput.value = "";
        chatFile = null;
        groupImageInput.value = "";
        groupImagePreview.classList.add("hidden");
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        groupChatSendBtn.disabled = false;
      }
    });

    // Create Group Modal
    const closeCreateModal = () => {
      createModal.classList.add("hidden");
      createForm.reset();
      coverFile = null;
      groupCoverPreview.classList.add("hidden");
    };
    openCreateBtn.addEventListener("click", () => createModal.classList.remove("hidden"));
    createCloseBtn.addEventListener("click", closeCreateModal);
    createCancelBtn.addEventListener("click", closeCreateModal);

    groupCoverInput.addEventListener("change", async () => {
      const file = groupCoverInput.files && groupCoverInput.files[0];
      if (!file) return;
      try {
        const preview = await compressImage(file, 1280);
        coverFile = file;
        groupCoverImg.src = preview.previewUrl;
        groupCoverPreview.classList.remove("hidden");
      } catch (err) {
        showToast(err.message, "error");
      }
    });

    createForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = document.getElementById("group-name-input").value.trim();
      const description = document.getElementById("group-desc-input").value.trim();
      const group_type = document.getElementById("group-type-select").value;
      const submit = document.getElementById("create-group-submit-btn");
      submit.disabled = true;
      try {
        let coverUrl = null;
        if (coverFile) {
          const uploaded = await uploadCompressedImage(coverFile, 1280);
          coverUrl = uploaded.url;
        }
        const res = await apiFetch("/api/groups", {
          method: "POST",
          body: JSON.stringify({
            name,
            description,
            cover_image_url: coverUrl,
            group_type,
          }),
        });
        closeCreateModal();
        showToast("Group created!", "success");
        await loadGroups();
        openGroupWorkspace(res.group.id);
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        submit.disabled = false;
      }
    });

    // Real-time Group WS Events
    onWsEvent((evt) => {
      if (evt.type === "new_group_message" && evt.group_id === activeGroupId && evt.message) {
        if (state.blockedIds.has(evt.message.author.id)) return;
        const empty = groupMsgsList.querySelector(".empty-state");
        if (empty) empty.remove();
        if (!currentGroupMessages.some((m) => m.id === evt.message.id)) {
          currentGroupMessages.push(evt.message);
        }
        if (!groupMsgsList.querySelector(`[data-group-msg-id="${evt.message.id}"]`)) {
          groupMsgsList.insertAdjacentHTML("beforeend", renderGroupMessage(evt.message));
          initAudioPlayers(groupMsgsList);
          groupMsgsList.scrollTop = groupMsgsList.scrollHeight;
        }
      } else if (evt.type === "group_pin_updated" && evt.group_id === activeGroupId) {
        renderPinnedBanner(evt.pinned_message || null);
      } else if (evt.type === "group_typing" && evt.group_id === activeGroupId) {
        if (evt.is_typing) {
          groupTypingText.textContent = `${evt.nickname} ${t("messenger_typing")}`;
          groupTypingBar.classList.remove("hidden");
          if (groupTypingTimer) clearTimeout(groupTypingTimer);
          groupTypingTimer = setTimeout(() => groupTypingBar.classList.add("hidden"), 3000);
        } else {
          groupTypingBar.classList.add("hidden");
        }
      } else if (evt.type === "group_updated") {
        if (activeGroupId && evt.group_id === activeGroupId) {
          if (evt.removed_user_id && state.user && evt.removed_user_id === state.user.id) {
            showToast("You were removed from this group.", "error");
            closeWorkspace();
          } else {
            openGroupWorkspace(activeGroupId);
          }
        } else {
          loadGroups();
        }
      }
    });

    await loadGroups();
    const params = new URLSearchParams(window.location.search);
    const groupParam = Number(params.get("group"));
    if (groupParam) {
      await openGroupWorkspace(groupParam);
    }
  }

  // -------------------------------------------------------------------------
  // Page 5: Profile, Friends & Blocking (profile.html)
  // -------------------------------------------------------------------------
  async function initProfilePage() {
    if (!(await ensureAuthenticatedSession())) return;

    const params = new URLSearchParams(window.location.search);
    const paramUid = Number(params.get("user"));
    const targetUserId = paramUid || state.user.id;
    const isOwnProfile = targetUserId === state.user.id;

    const avatarWrap = document.getElementById("profile-avatar-wrap");
    const displayName = document.getElementById("profile-display-name");
    const rankBadgeEl = document.getElementById("profile-rank-badge");
    const onlineBadge = document.getElementById("profile-online-badge");
    const bioDisplay = document.getElementById("profile-bio-display");
    const otherActions = document.getElementById("profile-other-actions");

    const editCard = document.getElementById("profile-edit-card");
    const editError = document.getElementById("profile-edit-error");
    const editForm = document.getElementById("profile-edit-form");
    const avatarInput = document.getElementById("profile-avatar-input");
    const avatarBtn = document.getElementById("profile-avatar-btn");
    const avatarStatus = document.getElementById("profile-avatar-status");
    const nickInput = document.getElementById("profile-nickname-input");
    const bioInput = document.getElementById("profile-bio-input");
    const recCodeSpan = document.getElementById("profile-recovery-code");
    const recToggleBtn = document.getElementById("profile-recovery-toggle");
    const recCopyBtn = document.getElementById("profile-recovery-copy");
    const secStatusEl = document.getElementById("profile-security-status");
    const secQuestionSelect = document.getElementById("profile-security-question");
    const secAnswerInput = document.getElementById("profile-security-answer");

    const connectionsCard = document.getElementById("profile-connections-card");
    const connectionsList = document.getElementById("connections-list");
    const postsHeading = document.getElementById("profile-posts-heading");
    const postsTabsWrap = document.getElementById("profile-posts-tabs");
    const postsList = document.getElementById("profile-posts-list");
    const nukeCard = document.getElementById("profile-nuke-card");
    const nukeBtn = document.getElementById("nuke-account-btn");
    const nukeFinalModal = document.getElementById("nuke-final-modal");
    const nukeFinalCancelBtn = document.getElementById("nuke-final-cancel-btn");
    const nukeFinalConfirmBtn = document.getElementById("nuke-final-confirm-btn");

    let activeConnTab = "friends";
    let activePostsTab = "posts";
    let connectionsData = { friends: [], received_requests: [], sent_requests: [], blocked_users: [] };
    let ownPostsCache = [];
    let postsStore = [];
    let pendingAvatarUrl = null;
    let recoveryRevealed = false;
    let viewedUser = null;

    bindPostInteractions(postsList, postsStore, null, (postId, isBookmarked) => {
      const ownMatch = ownPostsCache.find((p) => p.id === postId);
      if (ownMatch) ownMatch.bookmarked_by_me = isBookmarked;
      if (activePostsTab === "saved" && !isBookmarked) {
        const idx = postsStore.findIndex((p) => p.id === postId);
        if (idx >= 0) postsStore.splice(idx, 1);
        const card = postsList.querySelector(`[data-post-id="${postId}"]`);
        if (card) card.remove();
        if (!postsStore.length) {
          postsList.innerHTML = `<div class="card empty-state">No saved posts yet. Bookmark posts using 🔖 to find them here.</div>`;
        }
      }
    });

    function renderPostsListView(items, emptyMessage) {
      postsStore.length = 0;
      (items || []).forEach((p) => postsStore.push(p));
      if (!postsStore.length) {
        postsList.innerHTML = `<div class="card empty-state">${escapeHtml(emptyMessage)}</div>`;
      } else {
        postsList.innerHTML = postsStore.map(renderPostCard).join("");
      }
    }

    async function loadSavedBookmarks() {
      postsList.innerHTML = `<div class="card empty-state">${escapeHtml(t("loading"))}</div>`;
      try {
        const data = await apiFetch("/api/bookmarks");
        renderPostsListView(
          data.posts || [],
          "No saved posts yet. Bookmark posts using 🔖 to find them here."
        );
      } catch (err) {
        postsList.innerHTML = `<div class="card empty-state">${escapeHtml(err.message)}</div>`;
      }
    }

    function renderOtherProfileActions(u) {
      let friendAction = "";
      if (u.friendship_status === "friends") {
        friendAction = `<button type="button" class="btn btn-outline btn-sm" data-prof-unfriend="${u.id}">${escapeHtml(t("profile_btn_unfriend"))}</button>`;
      } else if (u.friendship_status === "pending_sent") {
        friendAction = `<button type="button" class="btn btn-ghost btn-sm" data-prof-cancel="${u.id}">${escapeHtml(t("profile_btn_cancel_req"))}</button>`;
      } else if (u.friendship_status === "pending_received") {
        friendAction = `<button type="button" class="btn btn-gold btn-sm" data-prof-accept="${u.id}">${escapeHtml(t("profile_btn_accept"))}</button>`;
      } else if (!u.is_blocked_by_me && !u.has_blocked_me) {
        friendAction = `<button type="button" class="btn btn-gold btn-sm" data-prof-add="${u.id}">${escapeHtml(t("btn_add_friend"))}</button>`;
      }

      const blockAction = u.is_blocked_by_me
        ? `<button type="button" class="btn btn-outline btn-sm" data-prof-unblock="${u.id}">${escapeHtml(t("btn_unblock_user"))}</button>`
        : `<button type="button" class="btn btn-danger btn-sm" data-prof-block="${u.id}">${escapeHtml(t("btn_block_user"))}</button>`;

      otherActions.innerHTML = `
        ${friendAction}
        <a href="/messages.html?user=${u.id}" class="btn btn-outline btn-sm">${escapeHtml(t("btn_secret_chat"))}</a>
        ${blockAction}
      `;
    }

    async function loadProfile() {
      try {
        const data = await apiFetch(`/api/users/${targetUserId}`);
        viewedUser = data.user;
        avatarWrap.innerHTML = avatarHtml(viewedUser, "lg", true);
        displayName.textContent = viewedUser.nickname;
        if (rankBadgeEl && viewedUser.rank) {
          rankBadgeEl.outerHTML = `<span id="profile-rank-badge" class="rank-badge rank-${escapeHtml(viewedUser.rank.tier)}">${viewedUser.rank.tier === "golden-circle" ? "👑" : viewedUser.rank.tier === "active-voice" ? "⚡" : "✦"} ${escapeHtml(viewedUser.rank.label)}</span>`;
        }
        const online = isUserOnline(viewedUser);
        onlineBadge.textContent = online ? t("online") : t("offline");
        onlineBadge.className = `badge ${online ? "badge-gold" : "badge-dark"}`;
        bioDisplay.textContent = viewedUser.bio || "No bio yet.";

        if (isOwnProfile) {
          editCard.classList.remove("hidden");
          connectionsCard.classList.remove("hidden");
          if (postsTabsWrap) postsTabsWrap.classList.remove("hidden");
          if (nukeCard) nukeCard.classList.remove("hidden");
          otherActions.classList.add("hidden");
          nickInput.value = viewedUser.nickname;
          bioInput.value = viewedUser.bio || "";
          recCodeSpan.textContent = recoveryRevealed ? viewedUser.recovery_code : "•••••••";
          if (secQuestionSelect) {
            secQuestionSelect.value = viewedUser.security_question || "";
          }
          if (secAnswerInput) {
            secAnswerInput.value = "";
          }
          if (secStatusEl) {
            const configured = Boolean(viewedUser.has_security_question);
            secStatusEl.textContent = configured ? "Configured ✓" : "Not set";
            secStatusEl.className = `badge ${configured ? "badge-gold" : "badge-dark"}`;
          }
        } else {
          editCard.classList.add("hidden");
          connectionsCard.classList.add("hidden");
          if (postsTabsWrap) postsTabsWrap.classList.add("hidden");
          if (nukeCard) nukeCard.classList.add("hidden");
          otherActions.classList.remove("hidden");
          renderOtherProfileActions(viewedUser);
        }

        ownPostsCache = data.posts || [];
        if (activePostsTab === "saved" && isOwnProfile) {
          await loadSavedBookmarks();
        } else {
          renderPostsListView(ownPostsCache, "No posts yet.");
        }
      } catch (err) {
        showToast(err.message, "error");
      }
    }

    function renderConnectionsTab() {
      document.getElementById("count-friends").textContent = String(connectionsData.friends.length);
      document.getElementById("count-received").textContent = String(connectionsData.received_requests.length);
      document.getElementById("count-sent").textContent = String(connectionsData.sent_requests.length);
      document.getElementById("count-blocked").textContent = String(connectionsData.blocked_users.length);

      let items = [];
      if (activeConnTab === "friends") items = connectionsData.friends;
      else if (activeConnTab === "received") items = connectionsData.received_requests;
      else if (activeConnTab === "sent") items = connectionsData.sent_requests;
      else if (activeConnTab === "blocked") items = connectionsData.blocked_users;

      if (!items.length) {
        const emptyKeys = {
          friends: "profile_empty_friends",
          received: "profile_empty_received",
          sent: "profile_empty_sent",
          blocked: "profile_empty_blocked",
        };
        connectionsList.innerHTML = `<div class="empty-state" style="grid-column: 1/-1; padding: 20px;">${escapeHtml(t(emptyKeys[activeConnTab]))}</div>`;
        return;
      }

      connectionsList.innerHTML = items
        .map((u) => {
          let btns = "";
          if (activeConnTab === "friends") {
            btns = `
              <a href="/messages.html?user=${u.id}" class="btn btn-gold btn-xs">${escapeHtml(t("btn_secret_chat"))}</a>
              <button type="button" class="btn btn-danger btn-xs" data-conn-unfriend="${u.id}">${escapeHtml(t("profile_btn_unfriend"))}</button>
            `;
          } else if (activeConnTab === "received") {
            btns = `
              <button type="button" class="btn btn-gold btn-xs" data-conn-accept="${u.id}">${escapeHtml(t("profile_btn_accept"))}</button>
              <button type="button" class="btn btn-danger btn-xs" data-conn-decline="${u.id}">${escapeHtml(t("profile_btn_decline"))}</button>
            `;
          } else if (activeConnTab === "sent") {
            btns = `<button type="button" class="btn btn-ghost btn-xs" data-conn-cancel="${u.id}">${escapeHtml(t("profile_btn_cancel_req"))}</button>`;
          } else if (activeConnTab === "blocked") {
            btns = `<button type="button" class="btn btn-outline btn-xs" data-conn-unblock="${u.id}">${escapeHtml(t("btn_unblock_user"))}</button>`;
          }

          return `
            <div class="connection-card">
              <div style="display: flex; align-items: center; gap: 10px; min-width: 0;">
                ${avatarHtml(u, "sm", activeConnTab !== "blocked")}
                <a href="/profile.html?user=${u.id}" style="font-weight: 700; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                  ${escapeHtml(u.nickname)}
                </a>
                ${rankBadgeHtml(u)}
              </div>
              <div style="display: flex; gap: 6px; flex-shrink: 0;">${btns}</div>
            </div>
          `;
        })
        .join("");
    }

    async function loadConnections() {
      if (!isOwnProfile) return;
      try {
        connectionsData = await apiFetch("/api/friends");
        renderConnectionsTab();
      } catch (_e) {}
    }

    if (isOwnProfile) {
      avatarBtn.addEventListener("click", () => avatarInput.click());
      avatarInput.addEventListener("change", async () => {
        const file = avatarInput.files && avatarInput.files[0];
        if (!file) return;
        avatarStatus.textContent = "Compressing & uploading...";
        try {
          const uploaded = await uploadCompressedImage(file, 512);
          pendingAvatarUrl = uploaded.url;
          avatarStatus.textContent = "Avatar ready — click Save Changes!";
          await apiFetch("/api/profile", {
            method: "PUT",
            body: JSON.stringify({ avatar_url: pendingAvatarUrl }),
          });
          avatarStatus.textContent = "Avatar updated!";
          showToast("Avatar updated!", "success");
          await loadProfile();
          hydrateSidebarShell();
        } catch (err) {
          avatarStatus.textContent = "";
          showToast(err.message, "error");
        }
      });

      recToggleBtn.addEventListener("click", () => {
        recoveryRevealed = !recoveryRevealed;
        recCodeSpan.textContent =
          recoveryRevealed && viewedUser ? viewedUser.recovery_code : "•••••••";
        recToggleBtn.textContent = recoveryRevealed
          ? t("profile_recovery_hide")
          : t("profile_recovery_reveal");
      });

      recCopyBtn.addEventListener("click", () => {
        if (viewedUser && viewedUser.recovery_code) {
          copyToClipboard(viewedUser.recovery_code);
        }
      });

      editForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        editError.classList.add("hidden");
        const saveBtn = document.getElementById("profile-save-btn");
        const secQuestionVal = secQuestionSelect ? secQuestionSelect.value : "";
        const secAnswerVal = secAnswerInput ? secAnswerInput.value : "";

        const bodyPayload = {
          nickname: nickInput.value.trim(),
          bio: bioInput.value.trim(),
        };
        if (secAnswerVal.trim()) {
          if (!secQuestionVal) {
            editError.textContent = "Choose a security question before saving your security answer.";
            editError.classList.remove("hidden");
            return;
          }
          bodyPayload.security_question = secQuestionVal;
          bodyPayload.security_answer = secAnswerVal;
        } else if (secQuestionVal && secQuestionVal !== (viewedUser && viewedUser.security_question || "")) {
          editError.textContent = "Enter a secret security answer to update your security question.";
          editError.classList.remove("hidden");
          return;
        }

        saveBtn.disabled = true;
        try {
          const res = await apiFetch("/api/profile", {
            method: "PUT",
            body: JSON.stringify(bodyPayload),
          });
          saveSession(state.token, res.user);
          hydrateSidebarShell();
          await loadProfile();
          showToast("Profile saved!", "success");
        } catch (err) {
          editError.textContent = err.message;
          editError.classList.remove("hidden");
        } finally {
          saveBtn.disabled = false;
        }
      });

      document.querySelectorAll("[data-profile-posts-tab]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          activePostsTab = btn.dataset.profilePostsTab;
          document.querySelectorAll("[data-profile-posts-tab]").forEach((b) => b.classList.toggle("active", b === btn));
          if (activePostsTab === "saved") {
            if (postsHeading) postsHeading.textContent = t("profile_tab_saved");
            await loadSavedBookmarks();
          } else {
            if (postsHeading) postsHeading.textContent = t("profile_posts_title");
            renderPostsListView(ownPostsCache, "No posts yet.");
          }
        });
      });

      if (nukeBtn && nukeFinalModal) {
        nukeBtn.addEventListener("click", async () => {
          const firstOk = await showConfirmModal(
            "Nuke Account? (Step 1 of 2)",
            "WARNING: This will permanently delete your account, posts, comments, bookmarks, and all messages immediately. Continue to final confirmation?"
          );
          if (!firstOk) return;
          nukeFinalModal.classList.remove("hidden");
        });

        nukeFinalCancelBtn.addEventListener("click", () => {
          nukeFinalModal.classList.add("hidden");
        });

        nukeFinalConfirmBtn.addEventListener("click", async () => {
          nukeFinalConfirmBtn.disabled = true;
          try {
            await apiFetch("/api/account/nuke", { method: "DELETE" });
            clearSession();
            if (state.ws) state.ws.close();
            nukeFinalModal.classList.add("hidden");
            showToast("Account permanently deleted.", "info");
            window.location.href = "/index.html";
          } catch (err) {
            showToast(err.message, "error");
            nukeFinalConfirmBtn.disabled = false;
          }
        });
      }

      document.querySelectorAll("[data-conn-tab]").forEach((btn) => {
        btn.addEventListener("click", () => {
          activeConnTab = btn.dataset.connTab;
          document.querySelectorAll("[data-conn-tab]").forEach((b) => b.classList.toggle("active", b === btn));
          renderConnectionsTab();
        });
      });

      connectionsList.addEventListener("click", async (e) => {
        const btn = e.target.closest("button");
        if (!btn) return;
        try {
          if (btn.dataset.connUnfriend) {
            await apiFetch(`/api/friends/${btn.dataset.connUnfriend}`, { method: "DELETE" });
          } else if (btn.dataset.connAccept) {
            await apiFetch(`/api/friends/accept/${btn.dataset.connAccept}`, { method: "POST" });
          } else if (btn.dataset.connDecline) {
            await apiFetch(`/api/friends/decline/${btn.dataset.connDecline}`, { method: "POST" });
          } else if (btn.dataset.connCancel) {
            await apiFetch(`/api/friends/cancel/${btn.dataset.connCancel}`, { method: "DELETE" });
          } else if (btn.dataset.connUnblock) {
            await apiFetch(`/api/users/${btn.dataset.connUnblock}/block`, { method: "DELETE" });
            state.blockedIds.delete(Number(btn.dataset.connUnblock));
          }
          await loadConnections();
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    } else {
      otherActions.addEventListener("click", async (e) => {
        const btn = e.target.closest("button");
        if (!btn) return;
        try {
          if (btn.dataset.profAdd) {
            await apiFetch(`/api/friends/request/${btn.dataset.profAdd}`, { method: "POST" });
          } else if (btn.dataset.profAccept) {
            await apiFetch(`/api/friends/accept/${btn.dataset.profAccept}`, { method: "POST" });
          } else if (btn.dataset.profCancel) {
            await apiFetch(`/api/friends/cancel/${btn.dataset.profCancel}`, { method: "DELETE" });
          } else if (btn.dataset.profUnfriend) {
            await apiFetch(`/api/friends/${btn.dataset.profUnfriend}`, { method: "DELETE" });
          } else if (btn.dataset.profBlock) {
            await apiFetch(`/api/users/${btn.dataset.profBlock}/block`, { method: "POST" });
            state.blockedIds.add(Number(btn.dataset.profBlock));
          } else if (btn.dataset.profUnblock) {
            await apiFetch(`/api/users/${btn.dataset.profUnblock}/block`, { method: "DELETE" });
            state.blockedIds.delete(Number(btn.dataset.profUnblock));
          }
          await loadProfile();
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    }

    onWsEvent((evt) => {
      if (evt.type === "friend_update" || evt.type === "block_updated") {
        if (isOwnProfile) loadConnections();
        else loadProfile();
      } else if (evt.type === "user_status" && viewedUser && evt.user_id === viewedUser.id) {
        viewedUser.online = evt.online;
        onlineBadge.textContent = evt.online ? t("online") : t("offline");
        onlineBadge.className = `badge ${evt.online ? "badge-gold" : "badge-dark"}`;
      }
    });

    await Promise.all([loadProfile(), loadConnections()]);
  }

  // -------------------------------------------------------------------------
  // Bootstrap
  // -------------------------------------------------------------------------
  document.addEventListener("DOMContentLoaded", () => {
    initLightbox();
    const page = document.body.dataset.page;
    if (page === "entry") initEntryPage();
    else if (page === "home") initHomePage();
    else if (page === "messages") initMessagesPage();
    else if (page === "groups") initGroupsPage();
    else if (page === "profile") initProfilePage();
  });
})();

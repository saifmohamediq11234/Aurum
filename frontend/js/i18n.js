(function () {
  "use strict";

  const I18N_DICTIONARY = {
    en: {
      // Brand & General
      brand_name: "AURUM",
      brand_tagline: "Sovereign Social & Encrypted Circles",
      loading: "Loading...",
      cancel: "Cancel",
      save: "Save",
      delete: "Delete",
      close: "Close",
      confirm: "Confirm",
      copy: "Copy",
      copied: "Copied!",
      online: "Online",
      offline: "Offline",
      public_badge: "Public",
      private_badge: "Private",
      owner_badge: "Owner",
      admin_badge: "Admin",
      member_badge: "Member",
      search_placeholder: "Search...",
      no_results: "Nothing found.",

      // Entry Gate (index.html)
      entry_title: "Enter the Circle",
      entry_subtitle: "No email. No password. Just your chosen identity.",
      entry_nickname_label: "Nickname",
      entry_nickname_placeholder: "Choose a unique nickname (e.g. GoldenFalcon)",
      entry_recovery_label: "Recovery Code (Optional)",
      entry_recovery_placeholder: "Returning from a new browser? e.g. BG-4921",
      entry_recovery_hint: "Leave blank to register a new nickname with a security question and answer.",
      security_question_label: "Secret Security Question",
      security_question_choose: "Choose a security question...",
      security_question_fav_number: "What is your favorite number?",
      security_question_city: "What city were you born in?",
      security_question_secret_word: "What is your secret code word?",
      security_question_school: "What was the name of your first school?",
      security_question_pet: "What was the name of your first pet?",
      security_question_nickname: "What was your childhood nickname?",
      security_answer_label: "Secret Answer",
      security_answer_placeholder: "Enter an answer you will remember",
      security_answer_hint: "Your answer is stored as a secure one-way hash.",
      security_recover_toggle: "Forgot Recovery Code?",
      security_recover_title: "Forgot Recovery Code?",
      security_recover_hint: "Verify your Nickname and Secret Security Answer to sign in and reveal your Recovery Code.",
      security_recover_submit: "Verify & Reveal Recovery Code",
      emoji_picker_label: "Choose an emoji",
      global_search_placeholder: "Search users, groups, posts...",
      entry_disclaimer_text:
        "I agree to the Platform Rules: This platform bears zero responsibility for user-generated content. I commit to no bullying or harassment. Free discussion is allowed on all topics, strictly excluding terrorism.",
      entry_view_rules: "View Full Platform Rules",
      entry_submit_btn: "Enter Platform",
      entry_rules_modal_title: "Platform Rules & Charter",
      entry_rules_p1:
        "1. Zero Platform Liability: All posts, polls, comments, images, and messages are solely the responsibility of their respective authors. The platform bears zero responsibility for user-generated content.",
      entry_rules_p2:
        "2. Respect & Anti-Harassment: You commit to zero bullying, targeted harassment, doxxing, or personal intimidation against other members.",
      entry_rules_p3:
        "3. Free Expression & Red Line: Open, unrestricted discussion is welcomed on all political, cultural, social, and personal topics. The sole strict red line is terrorism-related content, propaganda, recruitment, or violent extremism incitement, which is automatically blocked.",
      entry_rules_p4:
        "4. Identity & Recovery: No email or phone number is collected. Guard your Recovery Code and security answer carefully so you can restore your nickname on another browser or device.",
      entry_rules_accept_btn: "Understood",
      recovery_modal_title: "Your Identity Is Ready",
      recovery_modal_subtitle:
        "Save this unique Recovery Code in a safe place. You can also recover your account with the security question and answer you chose.",
      recovery_modal_code_label: "Recovery Code",
      recovery_modal_continue: "Continue to Home Feed",

      // Navigation & Sidebar
      nav_home: "Home",
      nav_messenger: "Messenger",
      nav_groups: "Groups",
      nav_profile: "Profile",
      nav_logout: "Logout",
      notifications_title: "Notifications",
      notifications_mark_read: "Mark all read",
      notifications_empty: "No notifications yet.",
      recovery_banner_prefix: "Save your Recovery Code:",
      recovery_banner_dismiss: "Dismiss",

      // Home Feed (home.html)
      composer_placeholder: "Share an unfiltered thought, image, or poll with the network...",
      composer_add_image: "Photo",
      composer_add_poll: "Quick Poll",
      composer_anonymous_whisper: "Anonymous Whisper",
      composer_post_btn: "Publish",
      composer_poll_question_placeholder: "Ask a poll question...",
      composer_poll_option_placeholder: "Option",
      composer_add_option: "+ Add Option",
      feed_tab_latest: "Live Feed",
      feed_tab_trending: "Trending",
      feed_empty: "No posts yet. Start the conversation above!",
      post_like: "Like",
      post_comment: "Comment",
      post_share: "Share",
      post_save: "Save",
      post_saved: "Saved",
      post_edit: "Edit",
      post_delete: "Delete",
      post_edited_tag: "(edited)",
      post_shared_label: "shared a post",
      post_comment_placeholder: "Write a comment...",
      post_comment_send: "Reply",
      share_modal_title: "Share Post",
      share_modal_placeholder: "Add your commentary (optional)...",
      share_modal_submit: "Share Now",
      poll_votes_label: "votes",
      discovery_groups_title: "Trending Groups",
      discovery_users_title: "Suggested Users",
      discovery_see_all: "View all",
      btn_join: "Join",
      btn_request: "Request",
      btn_pending: "Pending",
      btn_open: "Open",
      btn_add_friend: "Add Friend",
      btn_friends: "Friends",
      btn_secret_chat: "Secret Chat",
      btn_block_user: "Block User",
      btn_unblock_user: "Unblock",

      // Messenger (messages.html)
      messenger_title: "Secret Chats",
      messenger_search_placeholder: "Search conversations...",
      messenger_empty_list: "No conversations yet. Start a Secret Chat from Suggested Users or Friends.",
      messenger_select_prompt: "Select a conversation to start encrypted real-time messaging.",
      messenger_disappearing_label: "Disappearing 30s",
      messenger_clear_chat: "Clear Chat",
      messenger_typing: "typing...",
      messenger_input_placeholder: "Write a secret message...",
      messenger_send_btn: "Send",
      messenger_blocked_notice: "Messaging is unavailable because one of you has blocked the other.",
      messenger_clear_confirm_title: "Clear Chat History?",
      messenger_clear_confirm_body:
        "This will permanently wipe all messages in this conversation from the server for both participants.",
      messenger_no_messages: "No messages yet. Say hello!",

      // Groups (groups.html)
      groups_title: "Public & Private Circles",
      groups_create_btn: "+ Create Group",
      groups_tab_all: "All Groups",
      groups_tab_mine: "My Groups",
      groups_tab_public: "Public",
      groups_tab_private: "Private",
      groups_empty: "No groups match your filter.",
      groups_btn_request_join: "Request to Join",
      groups_btn_enter_chat: "Enter Chat",
      groups_btn_leave: "Leave Group",
      groups_btn_back: "All Groups",
      groups_locked_title: "Private Group",
      groups_locked_desc: "Content and chat are hidden from non-members. Request to join to gain access once approved by an admin.",
      groups_tab_chat: "Group Chat",
      groups_tab_members: "Members",
      groups_tab_manage: "Manage",
      groups_manage_requests: "Pending Join Requests",
      groups_manage_no_requests: "No pending join requests.",
      groups_manage_members: "Member Roles & Moderation",
      groups_btn_approve: "Approve",
      groups_btn_decline: "Decline",
      groups_btn_promote: "Promote to Admin",
      groups_btn_demote: "Demote",
      groups_btn_remove: "Remove",
      groups_modal_title: "Create New Group",
      groups_modal_name_label: "Group Name",
      groups_modal_name_placeholder: "Enter group name...",
      groups_modal_desc_label: "Description",
      groups_modal_desc_placeholder: "What is this circle about?",
      groups_modal_cover_label: "Cover Image (Optional)",
      groups_modal_type_label: "Privacy Type",
      groups_modal_public_opt: "Public — Anyone can join and chat immediately",
      groups_modal_private_opt: "Private — Content hidden; requires admin approval",
      groups_modal_submit: "Create Group",
      groups_chat_placeholder: "Message the group...",

      // Profile (profile.html)
      profile_title: "Profile & Connections",
      profile_edit_title: "Edit Identity",
      profile_avatar_btn: "Change Avatar",
      profile_nickname_label: "Nickname",
      profile_bio_label: "Bio",
      profile_bio_placeholder: "Tell the network a bit about yourself...",
      profile_recovery_label: "Your Recovery Code",
      profile_recovery_reveal: "Reveal",
      profile_recovery_hide: "Hide",
      profile_save_btn: "Save Changes",
      profile_tab_friends: "My Friends",
      profile_tab_received: "Received Requests",
      profile_tab_sent: "Sent Requests",
      profile_tab_blocked: "Blocked Users",
      profile_empty_friends: "No friends yet. Connect with people from the feed!",
      profile_empty_received: "No incoming friend requests.",
      profile_empty_sent: "No pending sent requests.",
      profile_empty_blocked: "You have not blocked any users.",
      profile_btn_unfriend: "Unfriend",
      profile_btn_accept: "Accept",
      profile_btn_decline: "Decline",
      profile_btn_cancel_req: "Cancel Request",
      profile_posts_title: "Posts",
      profile_tab_posts: "Posts",
      profile_tab_saved: "Saved Posts",
      profile_security_title: "Account Recovery Security Question",
      profile_security_hint: "Set or update your security question and enter a new answer to save changes.",
      profile_nuke_title: "Danger Zone — Panic Account Nuke",
      profile_nuke_desc: "Immediately and permanently erase your account, all posts, comments, bookmarks, and messages. This action cannot be undone.",
      profile_nuke_btn: "Nuke Account",
      chat_reply_btn: "Reply",
      groups_pin_btn: "Pin",
      groups_unpin_btn: "Unpin",
      groups_pinned_label: "Pinned Announcement",
    },
    ar: {},
  };

  function resolve(key) {
    const lang = window.I18N ? window.I18N.currentLang : "en";
    const active = I18N_DICTIONARY[lang] || {};
    if (Object.prototype.hasOwnProperty.call(active, key) && active[key]) {
      return active[key];
    }
    return I18N_DICTIONARY.en[key] || key;
  }

  function t(key, vars) {
    let text = resolve(key);
    if (vars && typeof vars === "object") {
      Object.keys(vars).forEach((k) => {
        text = text.replace(new RegExp(`\\{${k}\\}`, "g"), String(vars[k]));
      });
    }
    return text;
  }

  function apply(root) {
    const scope = root || document;
    scope.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.getAttribute("data-i18n");
      if (key) el.textContent = t(key);
    });
    scope.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
      const key = el.getAttribute("data-i18n-placeholder");
      if (key) el.setAttribute("placeholder", t(key));
    });
    scope.querySelectorAll("[data-i18n-title]").forEach((el) => {
      const key = el.getAttribute("data-i18n-title");
      if (key) el.setAttribute("title", t(key));
    });
    scope.querySelectorAll("[data-i18n-aria]").forEach((el) => {
      const key = el.getAttribute("data-i18n-aria");
      if (key) el.setAttribute("aria-label", t(key));
    });
  }

  function setLanguage(lang) {
    const target = I18N_DICTIONARY[lang] ? lang : "en";
    window.I18N.currentLang = target;
    document.documentElement.lang = target;
    document.documentElement.dir = target === "ar" ? "rtl" : "ltr";
    try {
      localStorage.setItem("aurum_lang", target);
    } catch (_e) {}
    apply(document);
  }

  let initialLang = "en";
  try {
    const saved = localStorage.getItem("aurum_lang");
    if (saved && I18N_DICTIONARY[saved]) {
      initialLang = saved;
    }
  } catch (_e) {}

  window.I18N = {
    currentLang: initialLang,
    dict: I18N_DICTIONARY,
    t,
    apply,
    setLanguage,
  };
  window.t = t;

  document.documentElement.lang = initialLang;
  document.documentElement.dir = initialLang === "ar" ? "rtl" : "ltr";

  document.addEventListener("DOMContentLoaded", function () {
    apply(document);
  });
})();

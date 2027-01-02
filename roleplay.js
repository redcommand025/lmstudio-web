(function () {
  const L = window.LMW;
  const { sb, state, $, esc, toast, renderMarkdown, stripThink, rigApi, rigFetch, baseUrl, helperToken, vaultHeaders, sessionPayload, rigRunsUsable, lmwAsk, closeSidebar, autosize, copyText, downloadText, updateSend, openSettings, openModelMenu } = L;
  const RP = () => window.LMWRoleplayCore;

  // ---------- State ----------
  const S = {
    loaded: false, loading: false, active: false, sideTab: "chats",
    search: "", favOnly: false, tagFilter: "",
    characters: [], personas: [], lorebooks: [], entriesByBook: new Map(),
    groups: [], chats: [], messages: [], presets: [],
    currentChatId: null, currentCharId: null, currentGroupId: null,
    generating: false, abortCtrl: null, activeRunId: null, speakingCharId: null,
    autoRunning: false, autoTimer: null,
    lastPrompt: null, lastDecision: null,
    typingInfo: null, pacingTimer: null, stopFlag: false,
    streamText: "", streamReasoning: "", streamMsgEl: null,
    memories: [], privateChats: new Map(), openPrivateCharId: null,
    queue: [], drainingQueue: false, followUpInterrupt: false, lastFollowUp: null,
    sideCtrls: new Set(), helperQueue: null, bgPending: false,
  };

  const uid = () => state.user?.id || null;
  const isLocked = () => !!window.LMWComfy?.vaultLocked?.();
  const byId = (arr, id) => arr.find((x) => x.id === id) || null;
  const currentChat = () => byId(S.chats, S.currentChatId);
  const currentGroup = () => { const c = currentChat(); return c?.group_id ? byId(S.groups, c.group_id) : byId(S.groups, S.currentGroupId); };
  const currentChar = () => { const c = currentChat(); return c?.character_id ? byId(S.characters, c.character_id) : byId(S.characters, S.currentCharId); };
  const activePersona = () => {
    const c = currentChat();
    if (c?.persona_id) { const p = byId(S.personas, c.persona_id); if (p) return p; }
    return S.personas.find((p) => p.is_default) || S.personas[0] || { id: null, name: "User", avatar: "", description: "", position: "in_prompt", depth: 2, role: "system" };
  };

  const getNaturalState = (c = currentChat()) => (c?.natural_state && typeof c.natural_state === "object" ? c.natural_state : {});
  const getNaturalSettings = (c = currentChat(), grp = currentGroup()) => RP().normalizeNaturalSettings(getNaturalState(c).settings, grp?.natural_settings);
  const getPresentIds = (grp = currentGroup(), c = currentChat()) => RP().resolvePresenceIds(grp, getNaturalState(c));
  const getRelationships = (c = currentChat()) => (Array.isArray(getNaturalState(c).relationships) ? getNaturalState(c).relationships : []);

  async function saveNaturalState(chatId, patch) {
    const c = byId(S.chats, chatId); if (!c) return;
    const next = { ...getNaturalState(c), ...patch };
    await patchChat(chatId, { natural_state: next });
    return next;
  }

  // ---------- Story Mode & Character Minds State Helpers (v2.7.0) ----------
  const getStoryState = (c = currentChat()) => RP().normalizeStoryState(c?.story_state);
  const getStorySettings = (c = currentChat()) => getStoryState(c).settings;
  const getViewMode = (c = currentChat()) => getStorySettings(c).viewMode || "author";
  const getCharMemories = (charId) => (S.memories || []).filter((m) => m.character_id === charId);
  const getMemoriesByCharMap = () => {
    const out = {};
    for (const m of (S.memories || [])) {
      if (!out[m.character_id]) out[m.character_id] = [];
      out[m.character_id].push(m);
    }
    return out;
  };
  const getChatCharacters = (c = currentChat(), grp = currentGroup()) => {
    if (grp) return (grp.members || []).map((m) => byId(S.characters, m.character_id)).filter(Boolean);
    const ch = currentChar();
    return ch ? [ch] : [];
  };

  async function saveStoryState(chatId, updater) {
    const c = byId(S.chats, chatId); if (!c) return null;
    const cur = getStoryState(c);
    const next = typeof updater === "function" ? RP().normalizeStoryState(updater(cur)) : RP().normalizeStoryState({ ...cur, ...updater });
    await patchChat(chatId, { story_state: next });
    return next;
  }

  async function loadChatMemories(chatId) {
    if (!chatId) { S.memories = []; return; }
    try {
      const { data, error } = await sb.from("rp_character_memories").select("*").eq("chat_id", chatId).order("turn_created", { ascending: false }).limit(400);
      if (!error) S.memories = data || [];
    } catch {}
  }

  // ---------- Separate Character Chats Helpers (v2.9.0) ----------
  async function loadPrivateChats(chatId) {
    S.privateChats = new Map();
    if (!chatId || !uid() || isLocked()) return;
    try {
      const [{ data: metas }, { data: entries }] = await Promise.all([
        sb.from("rp_private_chats").select("*").eq("chat_id", chatId),
        sb.from("rp_private_messages").select("*").eq("chat_id", chatId).order("seq", { ascending: true }).limit(1000),
      ]);
      if (Array.isArray(metas)) {
        for (const m of metas) S.privateChats.set(m.character_id, { meta: m, entries: [] });
      }
      if (Array.isArray(entries)) {
        for (const e of entries) {
          if (!S.privateChats.has(e.character_id)) {
            S.privateChats.set(e.character_id, { meta: { chat_id: chatId, character_id: e.character_id, summary: "", summary_up_to_seq: -1, seeded_up_to_seq: -1 }, entries: [] });
          }
          S.privateChats.get(e.character_id).entries.push(e);
        }
      }
    } catch {}
  }

  async function seedPrivateChatsForCurrentChat(c = currentChat(), grp = currentGroup()) {
    if (!c || !grp || !uid() || isLocked()) return;
    const members = (grp.members || []).map((m) => byId(S.characters, m.character_id)).filter(Boolean);
    if (!members.length) return;
    const charsById = new Map(S.characters.map((x) => [x.id, x]));
    const userName = activePersona()?.name || "User";
    const presenceStates = getStoryState(c).presence_states || {};
    const nowIso = new Date().toISOString();
    for (const ch of members) {
      const existing = S.privateChats.get(ch.id);
      if (existing && (existing.entries.length > 0 || (existing.meta && Number(existing.meta.seeded_up_to_seq) >= 0))) continue;
      const seeded = RP().seedPrivateChatFromHistory(S.messages, ch, { userName, charsById, presenceStates });
      const meta = {
        user_id: uid(), chat_id: c.id, character_id: ch.id,
        summary: "", summary_up_to_seq: -1, seeded_up_to_seq: seeded.seededUpToSeq,
        created_at: nowIso, updated_at: nowIso,
      };
      try {
        await sb.from("rp_private_chats").upsert(meta, { onConflict: "chat_id,character_id" });
      } catch {}
      const rows = seeded.entries.map((se) => ({
        id: (typeof crypto !== "undefined" && crypto.randomUUID) ? crypto.randomUUID() : ("p-" + ch.id + "-" + se.seq),
        user_id: uid(), chat_id: c.id, character_id: ch.id,
        seq: se.seq, kind: se.kind, main_msg_id: se.main_msg_id || null,
        speaker_name: se.speaker_name || "", content: se.content || "", thought: se.thought || "",
        drafts: se.drafts || [], recalled_memories: se.recalled_memories || [], extra: se.extra || {},
        created_at: nowIso,
      }));
      if (rows.length) {
        try { await sb.from("rp_private_messages").insert(rows); } catch {}
      }
      S.privateChats.set(ch.id, { meta, entries: rows });
    }
    renderBar();
  }

  function applyPrivateChatEvent(j) {
    if (!j || (j.chatId && j.chatId !== S.currentChatId)) return;
    if (Array.isArray(j.entries)) {
      for (const e of j.entries) {
        if (!e || !e.character_id) continue;
        if (!S.privateChats.has(e.character_id)) {
          S.privateChats.set(e.character_id, { meta: { chat_id: S.currentChatId, character_id: e.character_id, summary: "", summary_up_to_seq: -1 }, entries: [] });
        }
        const slot = S.privateChats.get(e.character_id);
        const dup = slot.entries.some((x) => (e.id && x.id === e.id) || (Number(x.seq) === Number(e.seq) && x.kind === e.kind && x.content === e.content));
        if (!dup) {
          slot.entries.push(e);
          slot.entries.sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
        }
      }
    }
    if (j.summary && j.summary.character_id) {
      const cid = j.summary.character_id;
      if (!S.privateChats.has(cid)) {
        S.privateChats.set(cid, { meta: { chat_id: S.currentChatId, character_id: cid, summary: "", summary_up_to_seq: -1 }, entries: [] });
      }
      const slot = S.privateChats.get(cid);
      slot.meta.summary = j.summary.summary || "";
      slot.meta.summary_up_to_seq = j.summary.summary_up_to_seq ?? slot.meta.summary_up_to_seq;
    }
    renderBar();
    if (S.openPrivateCharId && $("#rp-priv-entries")) {
      renderPrivateChatViewerBody(S.openPrivateCharId);
    }
  }

  async function reloadChatLorebooks() {
    try {
      const [lb, le] = await Promise.all([
        sb.from("rp_lorebooks").select("*").order("updated_at", { ascending: false }),
        sb.from("rp_lorebook_entries").select("*").order("insertion_order", { ascending: false }),
      ]);
      if (!lb.error && lb.data) S.lorebooks = lb.data;
      if (!le.error && le.data) {
        S.entriesByBook = new Map();
        for (const e of le.data) {
          if (!S.entriesByBook.has(e.lorebook_id)) S.entriesByBook.set(e.lorebook_id, []);
          S.entriesByBook.get(e.lorebook_id).push(e);
        }
      }
    } catch {}
  }

  async function setCharacterPerception(charId, stateName) {
    const c = currentChat(); const grp = currentGroup();
    if (!c) return;
    const valid = RP().PERCEPTION_STATES.includes(stateName) ? stateName : "present";
    await saveStoryState(c.id, (st) => ({ ...st, presence_states: { ...st.presence_states, [charId]: valid } }));
    if (grp) {
      if (valid === "absent") await setMemberPresence(charId, "leave");
      else if (valid === "present") await setMemberPresence(charId, "enter");
    }
    renderBar();
  }

  async function performTimeSkip(arg) {
    const c = currentChat(); if (!c) return;
    const parsed = RP().parseTimeSkip(arg);
    const chars = getChatCharacters(c, currentGroup());
    const resting = /rest|sleep|nap|overnight|morning/i.test(arg || "");
    const nextSt = await saveStoryState(c.id, (st) => {
      const nextScene = RP().advanceSceneTime(st.scene, parsed.minutes, parsed.label);
      if (parsed.targetTod) nextScene.time = parsed.targetTod;
      const nextSpaces = { ...st.spaces };
      if (st.settings.needsEnabled) {
        for (const ch of chars) {
          const sp = RP().ensureCharacterSpace(st, ch.id, ch);
          sp.needs = RP().applyNeedsTimeDelta(sp.needs, st.settings.needsConfig, parsed.minutes, { manaEnabled: sp.manaEnabled, resting });
          nextSpaces[ch.id] = sp;
        }
      }
      return { ...st, scene: nextScene, spaces: nextSpaces };
    });
    const timeLabel = [nextSt?.scene?.date, nextSt?.scene?.time].filter(Boolean).join(", ");
    await insertRpMessage({
      role: "system", is_system: true, speaker_name: "Time Skip",
      content: "⏩ *" + parsed.label + " pass" + (timeLabel ? " — now " + timeLabel : "") + ".*",
      extra: { scene_break: true, time_skip_minutes: parsed.minutes },
    });
    renderBar();
    renderMessages();
    toast("Skipped " + parsed.label + (nextSt?.settings?.needsEnabled ? " (needs updated)" : ""));
  }

  async function triggerWorldEvent(hint = "") {
    const c = currentChat(); if (!c) return;
    const model = state.model || c.model;
    if (!model) { toast("Pick a model first.", true); return; }
    const st = getStoryState(c);
    try {
      const wMsgs = RP().buildWorldEventPrompt({ scene: st.scene, state: st.state, recentMessages: S.messages, hint });
      const text = (await callSimpleLm(bgModelFor(c, model), wMsgs, { maxTokens: 150, temperature: 0.75, noThink: true })).trim();
      if (!text) { toast("No world event generated.", true); return; }
      const grp = currentGroup();
      const witnesses = grp ? RP().computeWitnessesForMessage({ presentIds: [...getPresentIds(grp, c)], presenceStates: st.presence_states, allMemberIds: getChatCharacters(c, grp).map((x) => x.id) }) : [];
      await insertRpMessage({
        role: "system", is_system: true, speaker_name: "World Event",
        content: text, extra: { world_event: true, witnesses },
      });
      renderMessages();
      L.followIfAtBottom(true);
    } catch (e) {
      toast("World event failed: " + (e.message || e), true);
    }
  }

  async function setMemberPresence(charId, action) {
    const c = currentChat(); const grp = currentGroup();
    if (!c || !grp) return;
    const allIds = (grp.members || []).filter((m) => !m.muted).map((m) => m.character_id);
    const cur = getPresentIds(grp, c);
    const nextArr = RP().applyPresenceEvent(cur, allIds, charId, action);
    await saveNaturalState(c.id, { present_ids: nextArr });
    renderBar();
    return nextArr;
  }

  function showTyping(info) {
    S.typingInfo = info || null;
    renderTyping();
  }
  function hideTyping() {
    S.typingInfo = null;
    const el = $("#rp-typing");
    if (el) el.remove();
  }
  function renderTyping() {
    const box = $("#messages");
    const existing = $("#rp-typing");
    if (!box || !S.active || isLocked() || !S.typingInfo) {
      if (existing) existing.remove();
      return;
    }
    const info = S.typingInfo;
    const label = info.label || ((info.speakerName || "Character") + " is typing");
    const el = existing || document.createElement("div");
    el.id = "rp-typing";
    el.className = "rp-typing";
    el.innerHTML =
      (info.speakerName ? '<span class="rp-typing-av">' + avHtml(info.avatar || "", info.speakerName) + '</span>' : '<span class="rp-typing-av">✦</span>') +
      '<span class="rp-typing-text">' + esc(label) + '</span>' +
      '<span class="rp-typing-dots" aria-hidden="true"><i></i><i></i><i></i></span>';
    if (!existing) box.appendChild(el);
    else if (box.lastElementChild !== el) box.appendChild(el);
    el.scrollIntoView({ block: "end" });
    L.followIfAtBottom(true);
  }

  function initials(name) {
    const parts = String(name || "?").trim().split(/\s+/);
    return ((parts[0]?.[0] || "") + (parts[1]?.[0] || parts[0]?.[1] || "")).toUpperCase() || "?";
  }
  // v2.13.0: Character expression sprite encryption (Privacy Lock) & ZIP inflation (mobile-light, memory cache only)
  const spriteUrlCache = new Map();
  function clearSpriteCache() { spriteUrlCache.clear(); }
  async function spriteAesKey(secret) {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("lmw-expr-v1:" + secret));
    return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  }
  async function sealSpriteDataUrl(dataUrl) {
    const secret = window.LMWComfy?.vaultSecret?.() || "";
    if (!secret || !dataUrl || !crypto?.subtle) return dataUrl;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await spriteAesKey(secret);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(dataUrl)));
    const toB64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s); };
    return { enc: 1, iv: toB64(iv), ct: toB64(ct) };
  }
  async function unsealSpriteEntry(entry, cacheKey = "") {
    if (!entry || isLocked()) return "";
    if (typeof entry === "string") return entry;
    if (!entry.enc || !entry.ct || !entry.iv) return "";
    const ck = cacheKey || (entry.iv + ":" + entry.ct.slice(0, 24));
    if (spriteUrlCache.has(ck)) return spriteUrlCache.get(ck);
    const secret = window.LMWComfy?.vaultSecret?.() || "";
    if (!secret || !crypto?.subtle) return "";
    try {
      const fromB64 = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
      const key = await spriteAesKey(secret);
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(entry.iv) }, key, fromB64(entry.ct));
      const url = new TextDecoder().decode(pt);
      spriteUrlCache.set(ck, url);
      return url;
    } catch { return ""; }
  }
  async function inflateZipEntry(entry) {
    if (entry.method === 0) return entry.compData;
    if (entry.method === 8 && typeof DecompressionStream === "function") {
      const ds = new DecompressionStream("deflate-raw");
      const w = ds.writable.getWriter(); w.write(entry.compData); w.close();
      return new Uint8Array(await new Response(ds.readable).arrayBuffer());
    }
    return null;
  }

  // v2.13.1: Roleplay Voices — in-memory per-message audio cache, rig Kokoro/Clone TTS + Built-in speechSynthesis fallback
  const ttsAudioCache = new Map(); // msgId -> { urls: string[], key: string }
  let activeTtsAudio = null;
  let activeTtsMsgId = null;
  let ttsFallbackNotified = false;
  function clearTtsCache() {
    stopSpeaking();
    for (const v of ttsAudioCache.values()) { for (const u of (v.urls || [])) { try { URL.revokeObjectURL(u); } catch {} } }
    ttsAudioCache.clear();
  }
  function stopSpeaking() {
    activeTtsMsgId = null;
    if (activeTtsAudio) { try { activeTtsAudio.pause(); activeTtsAudio.src = ""; } catch {} activeTtsAudio = null; }
    try { window.speechSynthesis?.cancel(); } catch {}
    document.querySelectorAll('.rp-act[data-act="speak"].on').forEach((b) => { b.classList.remove("on"); b.textContent = "▶"; });
  }
  function speakWithBuiltin(text, { builtinVoice = "", speed = 1.0, pitch = 1.0 } = {}) {
    return new Promise((resolve) => {
      if (typeof window === "undefined" || !window.speechSynthesis || !text) return resolve();
      const u = new SpeechSynthesisUtterance(text);
      u.rate = Math.max(0.5, Math.min(2.0, Number(speed) || 1.0));
      u.pitch = Math.max(0.5, Math.min(1.5, Number(pitch) || 1.0));
      if (builtinVoice) {
        const v = (window.speechSynthesis.getVoices() || []).find((x) => x.name === builtinVoice || x.voiceURI === builtinVoice);
        if (v) u.voice = v;
      }
      u.onend = () => resolve();
      u.onerror = () => resolve();
      window.speechSynthesis.speak(u);
    });
  }
  async function fetchRigTtsBlobUrl({ engine, text, voice, speed, pitch, refAudioBase64, refText }) {
    if (!L.rigBase || !helperToken()) throw new Error("Helper not connected");
    const res = await fetch(L.rigBase + "/api/tts/speak", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + helperToken(), ...vaultHeaders() },
      body: JSON.stringify({ engine, text, voice, speed, pitch, format: "mp3", refAudioBase64: refAudioBase64 || "", refText: refText || "" }),
    });
    if (!res.ok) throw new Error("TTS HTTP " + res.status);
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  }
  function playBlobUrl(url) {
    return new Promise((resolve) => {
      const a = new Audio(url);
      activeTtsAudio = a;
      a.onended = () => { if (activeTtsAudio === a) activeTtsAudio = null; resolve(); };
      a.onerror = () => { if (activeTtsAudio === a) activeTtsAudio = null; resolve(); };
      a.play().catch(() => resolve());
    });
  }
  async function speakTextWithVoice(rawText, { char = null, storyState = null, msgId = "", btnEl = null } = {}) {
    if (isLocked()) { toast("Unlock Privacy Lock to play voices.", true); return; }
    if (msgId && activeTtsMsgId === msgId) { stopSpeaking(); return; }
    stopSpeaking();
    const st = RP().normalizeStoryState(storyState || (currentChat() ? getStoryState(currentChat()) : {}));
    const set = st.settings;
    const vc = RP().normalizeVoiceConfig(char?.card_meta?.voice);
    const engine = vc.engine || set.voiceEngine || "builtin";
    const segs = RP().segmentTextForSpeech(rawText, { readMode: set.voiceReadMode, skipThoughts: set.voiceSkipThoughts !== false });
    if (!segs.length) { toast("Nothing to read in this message."); return; }
    activeTtsMsgId = msgId || "preview";
    if (btnEl) { btnEl.classList.add("on"); btnEl.textContent = "⏹"; }
    const myId = activeTtsMsgId;
    const cacheKey = engine + "|" + vc.voice + "|" + vc.speed + "|" + set.voiceReadMode + "|" + set.voiceNarratorVoice;
    try {
      if (msgId && ttsAudioCache.has(msgId) && ttsAudioCache.get(msgId).key === cacheKey) {
        for (const u of ttsAudioCache.get(msgId).urls) {
          if (activeTtsMsgId !== myId) break;
          await playBlobUrl(u);
        }
        return;
      }
      const cachedUrls = [];
      let refAudio = "";
      if (engine === "clone" && vc.cloneClip) {
        refAudio = await unsealSpriteEntry(vc.cloneClip, "vclip:" + (char?.id || "tmp"));
      }
      for (const seg of segs) {
        if (activeTtsMsgId !== myId) break;
        const segEngine = seg.kind === "narration" && engine === "clone" ? "rig" : engine;
        const segVoice = seg.kind === "narration" ? (set.voiceNarratorVoice || "bm_george") : (vc.voice || "af_heart");
        if (segEngine === "rig" || segEngine === "clone") {
          try {
            const url = await fetchRigTtsBlobUrl({
              engine: segEngine, text: seg.text, voice: segVoice, speed: vc.speed, pitch: vc.pitch,
              refAudioBase64: segEngine === "clone" ? refAudio : "", refText: vc.cloneTranscript,
            });
            cachedUrls.push(url);
            if (activeTtsMsgId !== myId) break;
            await playBlobUrl(url);
            continue;
          } catch {
            if (!ttsFallbackNotified) { ttsFallbackNotified = true; toast("Rig TTS unavailable — using built-in browser voice."); }
          }
        }
        await speakWithBuiltin(seg.text, { builtinVoice: vc.builtinVoice, speed: vc.speed, pitch: vc.pitch });
      }
      if (msgId && cachedUrls.length) {
        if (ttsAudioCache.size >= 24) {
          const oldest = ttsAudioCache.keys().next().value;
          const oldVal = ttsAudioCache.get(oldest);
          for (const u of (oldVal?.urls || [])) { try { URL.revokeObjectURL(u); } catch {} }
          ttsAudioCache.delete(oldest);
        }
        ttsAudioCache.set(msgId, { key: cacheKey, urls: cachedUrls });
      }
    } finally {
      if (activeTtsMsgId === myId) stopSpeaking();
    }
  }

  function avHtml(avatar, name, sealed = false) {
    if (isLocked() && sealed) return "🔒";
    if (avatar && !isLocked()) return '<img src="' + esc(avatar) + '" alt="' + esc(name || "") + '" loading="lazy" />';
    return esc(initials(name));
  }

  async function compressAvatar(file, maxSide = 256) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
      const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
      cv.getContext("2d").drawImage(img, 0, 0, w, h);
      return cv.toDataURL("image/jpeg", 0.82);
    } finally { URL.revokeObjectURL(url); }
  }

  // ---------- DOM Mounting ----------
  let domReady = false;
  // Roleplay temporarily uses the shared message area; keep the normal chat's empty state.
  let savedEmpty = null;
  function ensureDom() {
    if (domReady) return; domReady = true;
    const side = $("#sidebar");
    const sideBottom = side?.querySelector(".side-bottom");
    if (side && !$("#rp-sidebar")) {
      const el = document.createElement("div");
      el.id = "rp-sidebar"; el.className = "rp-sidebar";
      el.innerHTML = [
        '<div class="rp-side-tabs" role="tablist">',
        '  <button type="button" class="rp-side-tab active" data-tab="chats">Chats</button>',
        '  <button type="button" class="rp-side-tab" data-tab="characters">Characters</button>',
        '  <button type="button" class="rp-side-tab" data-tab="groups">Groups</button>',
        '</div>',
        '<div class="rp-side-tools">',
        '  <input id="rp-side-search" type="search" placeholder="Search…" aria-label="Search roleplay" />',
        '  <button id="rp-side-add" class="btn sm primary" type="button" title="Create new">＋</button>',
        '  <button id="rp-side-import" class="btn sm" type="button" title="Import card or JSONL">⤒</button>',
        '</div>',
        '<div id="rp-side-list" class="rp-side-list"></div>',
      ].join("\n");
      if (sideBottom) side.insertBefore(el, sideBottom); else side.appendChild(el);
      el.querySelectorAll(".rp-side-tab").forEach((b) => b.addEventListener("click", () => {
        S.sideTab = b.dataset.tab;
        el.querySelectorAll(".rp-side-tab").forEach((x) => x.classList.toggle("active", x === b));
        renderSidebar();
      }));
      $("#rp-side-search").addEventListener("input", (e) => { S.search = e.target.value; renderSidebar(); });
      $("#rp-side-add").addEventListener("click", () => {
        if (S.sideTab === "characters") openCharacterModal(null);
        else if (S.sideTab === "groups") openGroupModal(null);
        else newChat();
      });
      $("#rp-side-import").addEventListener("click", () => {
        if (S.sideTab === "chats") triggerJsonlImport();
        else triggerCardImport();
      });
    }
    const main = $(".main");
    const msgs = $("#messages");
    if (main && msgs && !$("#rp-bar")) {
      const bar = document.createElement("div");
      bar.id = "rp-bar"; bar.className = "rp-bar";
      main.insertBefore(bar, msgs);
    }
    if (!$("#rp-modal-root")) {
      const mr = document.createElement("div");
      mr.id = "rp-modal-root";
      document.body.appendChild(mr);
    }
    if (!$("#rp-file-card")) {
      const fc = document.createElement("input"); fc.id = "rp-file-card"; fc.type = "file"; fc.accept = ".png,.json,image/png,application/json"; fc.className = "hidden";
      fc.addEventListener("change", handleCardFileSelected); document.body.appendChild(fc);
      const fj = document.createElement("input"); fj.id = "rp-file-jsonl"; fj.type = "file"; fj.accept = ".jsonl,.txt,.json"; fj.className = "hidden";
      fj.addEventListener("change", handleJsonlFileSelected); document.body.appendChild(fj);
      const fl = document.createElement("input"); fl.id = "rp-file-lore"; fl.type = "file"; fl.accept = ".json,application/json"; fl.className = "hidden";
      fl.addEventListener("change", handleLoreFileSelected); document.body.appendChild(fl);
    }
  }

  // ---------- Supabase Load & CRUD ----------
  async function loadAll(force = false) {
    if (!uid()) return;
    if (S.loaded && !force) return;
    if (S.loading) return;
    S.loading = true;
    try {
      const [chars, pers, books, entries, groups, chats, presets] = await Promise.all([
        sb.from("rp_characters").select("*").order("updated_at", { ascending: false }).limit(200),
        sb.from("rp_personas").select("*").order("updated_at", { ascending: false }).limit(100),
        sb.from("rp_lorebooks").select("*").order("updated_at", { ascending: false }).limit(100),
        sb.from("rp_lorebook_entries").select("*").order("insertion_order", { ascending: false }).limit(2000),
        sb.from("rp_groups").select("*").order("updated_at", { ascending: false }).limit(100),
        sb.from("rp_chats").select("*").order("updated_at", { ascending: false }).limit(200),
        sb.from("rp_presets").select("*").order("updated_at", { ascending: false }).limit(100),
      ]);
      S.characters = chars.data || [];
      S.personas = pers.data || [];
      S.lorebooks = books.data || [];
      S.entriesByBook = new Map();
      for (const e of entries.data || []) {
        if (!S.entriesByBook.has(e.lorebook_id)) S.entriesByBook.set(e.lorebook_id, []);
        S.entriesByBook.get(e.lorebook_id).push(e);
      }
      S.groups = groups.data || [];
      S.chats = chats.data || [];
      S.presets = presets.data || [];
      S.loaded = true;
      if (!S.currentChatId && S.chats.length) {
        await openChat(S.chats[0].id);
      } else {
        renderAll();
      }
    } catch (e) {
      toast("Couldn't load roleplay data: " + (e.message || e), true);
    } finally { S.loading = false; }
  }

  async function openChat(chatId) {
    stopAutoMode();
    S.currentChatId = chatId;
    const c = currentChat();
    S.currentCharId = c?.character_id || null;
    S.currentGroupId = c?.group_id || null;
    S.messages = [];
    S.lastPrompt = null;
    S.lastDecision = getNaturalState(c).last_decision || null;
    hideTyping();
    if (chatId) {
      const { data, error } = await sb.from("rp_messages").select("*").eq("chat_id", chatId).order("seq", { ascending: true }).order("created_at", { ascending: true }).limit(1000);
      if (error) toast("Failed to load messages: " + error.message, true);
      else S.messages = data || [];
      await Promise.all([loadChatMemories(chatId), loadPrivateChats(chatId)]);
    } else {
      S.memories = [];
      S.privateChats = new Map();
    }
    renderAll();
    L.jumpToBottom({ instant: true });
    updateSend();
    if (chatId) resumeActiveRoleplayRun(chatId).catch(() => {});
  }

  // If this page reloads while the rig is still writing a reply, keep watching that run
  // so the next send is queued instead of colliding with it.
  async function resumeActiveRoleplayRun(chatId) {
    if (!rigRunsUsable() || S.generating || S.currentChatId !== chatId) return;
    let active = null;
    try { active = await activeRoleplayRun(chatId); } catch { return; }
    if (!active || S.generating || S.currentChatId !== chatId) return;
    S.generating = true;
    S.activeRunId = active.id;
    renderBar();
    updateSend();
    try {
      const grp = currentGroup();
      if (grp) await consumeRoleplayTurnRun(active.id, currentChat());
      else await consumeRoleplayRun(active.id, null);
      const { data } = await sb.from("rp_messages").select("*").eq("chat_id", chatId).order("seq", { ascending: true }).order("created_at", { ascending: true }).limit(1000);
      if (S.currentChatId === chatId && Array.isArray(data)) S.messages = data;
    } catch (e) {
      if (e.name !== "AbortError" && !e.rpConflict) console.warn("Couldn't resume the roleplay reply:", e.message || e);
    } finally {
      if (S.currentChatId === chatId) {
        S.generating = false; S.activeRunId = null; S.abortCtrl = null;
        renderMessages(); renderBar(); updateSend();
        if (!S.drainingQueue && !S.stopFlag && S.queue.length) setTimeout(() => { drainQueue().catch(() => {}); }, 0);
      }
    }
  }

  async function startChatWithCharacter(charId) {
    const ch = byId(S.characters, charId);
    if (!ch || !uid()) return;
    const persona = activePersona();
    const now = new Date().toISOString();
    const row = {
      user_id: uid(), title: ch.name + " Story", character_id: ch.id, group_id: null,
      persona_id: persona?.id || null, model: state.model || "", sealed: !!ch.sealed,
      created_at: now, updated_at: now,
    };
    const { data, error } = await sb.from("rp_chats").insert(row).select().single();
    if (error) { toast(error.message, true); return; }
    S.chats.unshift(data);
    const greetings = [ch.first_mes, ...(Array.isArray(ch.alternate_greetings) ? ch.alternate_greetings : [])].filter((g) => String(g || "").trim());
    if (greetings.length) {
      const expanded = greetings.map((g) => RP().expandMacros(g, { char: ch.name, user: persona?.name || "User" }));
      const mRow = {
        user_id: uid(), chat_id: data.id, role: "assistant", speaker_id: ch.id, speaker_name: ch.name,
        swipes: expanded, swipe_id: 0, hidden: false, pinned: false, is_system: false, extra: { is_greeting: true }, seq: 0,
        created_at: now, updated_at: now,
      };
      await sb.from("rp_messages").insert(mRow);
    }
    await openChat(data.id);
    closeSidebar();
  }

  async function startChatWithGroup(groupId) {
    const grp = byId(S.groups, groupId);
    if (!grp || !uid()) return;
    const persona = activePersona();
    const now = new Date().toISOString();
    const row = {
      user_id: uid(), title: grp.name + " Chat", character_id: null, group_id: grp.id,
      persona_id: persona?.id || null, model: state.model || "", sealed: false,
      created_at: now, updated_at: now,
    };
    const { data, error } = await sb.from("rp_chats").insert(row).select().single();
    if (error) { toast(error.message, true); return; }
    S.chats.unshift(data);
    const members = (grp.members || []).filter((m) => !m.muted).map((m) => byId(S.characters, m.character_id)).filter(Boolean);
    if (members[0]?.first_mes) {
      const gText = RP().expandMacros(members[0].first_mes, { char: members[0].name, user: persona?.name || "User", group: members.map((x) => x.name) });
      await sb.from("rp_messages").insert({
        user_id: uid(), chat_id: data.id, role: "assistant", speaker_id: members[0].id, speaker_name: members[0].name,
        swipes: [gText], swipe_id: 0, hidden: false, pinned: false, is_system: false, extra: { is_greeting: true }, seq: 0,
        created_at: now, updated_at: now,
      });
    }
    await openChat(data.id);
    closeSidebar();
  }

  async function newChat() {
    const grp = currentGroup();
    if (grp) return startChatWithGroup(grp.id);
    const ch = currentChar();
    if (ch) return startChatWithCharacter(ch.id);
    if (S.characters.length) return startChatWithCharacter(S.characters[0].id);
    openCharacterModal(null);
  }

  async function patchChat(chatId, patch) {
    const next = { ...patch, updated_at: new Date().toISOString() };
    const c = byId(S.chats, chatId);
    if (c) Object.assign(c, next);
    const { error } = await sb.from("rp_chats").update(next).eq("id", chatId);
    if (error) toast("Save failed: " + error.message, true);
  }

  async function insertRpMessage(fields) {
    const c = currentChat(); if (!c || !uid()) return null;
    const now = new Date().toISOString();
    const seq = S.messages.length ? (Math.max(...S.messages.map((m) => Number(m.seq) || 0)) + 1) : 0;
    const grp = currentGroup();
    const nat = getNaturalSettings(c, grp);
    const extra = { ...(fields.extra || {}) };
    if (grp && nat.scenePresence && !fields.is_system && !Array.isArray(extra.witnesses)) {
      extra.witnesses = [...getPresentIds(grp, c)];
    }
    const row = {
      user_id: uid(), chat_id: c.id, role: fields.role || "user",
      speaker_id: fields.speaker_id || null, speaker_name: fields.speaker_name || "",
      swipes: Array.isArray(fields.swipes) ? fields.swipes : [String(fields.content ?? "")],
      swipe_id: Number(fields.swipe_id) || 0, hidden: !!fields.hidden, pinned: !!fields.pinned,
      is_system: !!fields.is_system, extra, seq, created_at: now, updated_at: now,
    };
    const { data, error } = await sb.from("rp_messages").insert(row).select().single();
    if (error) { toast(error.message, true); return null; }
    S.messages.push(data);
    await patchChat(c.id, {});
    return data;
  }

  async function patchRpMessage(msgId, patch) {
    const m = byId(S.messages, msgId);
    const next = { ...patch, updated_at: new Date().toISOString() };
    if (m) Object.assign(m, next);
    const { error } = await sb.from("rp_messages").update(next).eq("id", msgId);
    if (error) toast("Update failed: " + error.message, true);
  }

  // ---------- Active Lorebooks for Current Chat ----------
  function getActiveLorebooks() {
    const c = currentChat();
    const grp = currentGroup();
    const ch = currentChar();
    const pers = activePersona();
    const memberIds = new Set(grp ? (grp.members || []).map((m) => m.character_id) : (ch ? [ch.id] : []));
    const explicit = new Set(Array.isArray(c?.active_lorebook_ids) ? c.active_lorebook_ids : []);
    return S.lorebooks.filter((b) => {
      if (!b.enabled) return false;
      if (b.scope === "global") return true;
      if (b.scope === "character" && (memberIds.has(b.character_id) || (ch && ch.embedded_lorebook_id === b.id))) return true;
      if (b.scope === "chat" && b.chat_id === c?.id) return true;
      if (b.scope === "persona" && pers?.id && b.persona_id === pers.id) return true;
      if (explicit.has(b.id)) return true;
      return false;
    }).map((b) => ({ ...b, entries: S.entriesByBook.get(b.id) || [] }));
  }

  // v2.11.1: use the model's LOADED context length (app.js stores it as contextLength), not a fixed 8192.
  function loreReasonText(x) {
    const keys = (x.matchedKeys || []).filter((k) => k && k !== "(sticky)");
    const r = String(x.reason || "");
    if (r === "constant") return "always on (constant)";
    if (r === "sticky") return "still active from an earlier trigger (sticky)";
    if (r.startsWith("recursion:")) return 'mentioned in another active entry\'s text' + (keys.length ? ': "' + keys.join('", "') + '"' : "") + " (recursion step " + r.split(":")[1] + ")";
    return "key " + (keys.length ? '"' + keys.join('", "') + '"' : "") + " found in recent chat messages";
  }
  function loadedContextLength() {
    const m = L.currentModel;
    return Number(m?.contextLength) || Number(m?.loaded_context_length) || Number(m?.loadConfig?.context_length) || 0;
  }
  function roleplayContextLength(chat) {
    let override = 0;
    try { override = Number(getStorySettings(chat)?.contextSize) || 0; } catch { override = 0; }
    return RP().resolveRoleplayContext({ loadedContext: loadedContextLength(), override });
  }
  function getSamplerConfig(chat) {
    const base = RP().SAMPLER_PRESETS[chat?.sampler_preset || "default"] || RP().SAMPLER_PRESETS.default;
    return { ...base, ...(chat?.sampler_override || {}) };
  }

  // ---------- Prompt Assembly & Generation (v2.6.0 Natural) ----------
  function buildPromptForSpeaker(speakerChar, opts = {}) {
    const c = currentChat();
    const grp = currentGroup();
    const nat = getNaturalSettings(c, grp);
    const groupMembers = grp ? (grp.members || []).filter((m) => !m.muted).map((m) => byId(S.characters, m.character_id)).filter(Boolean) : [];
    const presentIds = (grp && nat.scenePresence) ? [...getPresentIds(grp, c)] : null;
    const persona = activePersona();
    const books = getActiveLorebooks();
    const sampler = getSamplerConfig(c);
    const msgs = opts.messagesOverride || S.messages;
    const maxCtx = roleplayContextLength(c);
    const recalled = (speakerChar && getStorySettings(c).characterSpaces)
      ? RP().recallCharacterMemories(getCharMemories(speakerChar.id), msgs.slice(-4).map((m) => RP().activeSwipeText(m)).join(" "), { currentTurn: getStoryState(c).scene.turnCount }).recalled
      : [];
    const usePriv = !!(nat.separateChats && grp && speakerChar && (opts.mode || "normal") === "normal");
    const privSlot = usePriv ? S.privateChats.get(speakerChar.id) : null;
    const privEntries = usePriv
      ? (privSlot?.entries?.length ? privSlot.entries : RP().seedPrivateChatFromHistory(msgs, speakerChar, { userName: persona?.name || "User", charsById: new Map(S.characters.map((x) => [x.id, x])), presenceStates: getStoryState(c).presence_states || {} }).entries)
      : [];
    const built = usePriv
      ? RP().buildPrivateChatPrompt({
          character: speakerChar, group: grp, groupMembers, persona,
          privateEntries: privEntries,
          scanMessages: msgs,
          privateSummary: privSlot?.meta?.summary || "",
          privateSummaryUpToSeq: privSlot?.meta?.summary_up_to_seq ?? -1,
          lorebooks: books, timedState: c?.timed_state || null, authorNote: c?.author_note || null,
          memoryNotes: Array.isArray(c?.memory_notes) ? c.memory_notes : [],
          templatePreset: c?.template_preset || "chat_completion",
          maxContext: maxCtx, maxResponseTokens: sampler.max_tokens || 512,
          naturalSettings: nat, presentIds, relationships: getRelationships(c),
          antiRepeatPhrases: opts.antiRepeatPhrases || [],
          storyState: getStoryState(c), recalledMemories: recalled,
        })
      : RP().buildRoleplayPrompt({
          character: speakerChar, group: grp, groupMembers, persona, messages: msgs,
          lorebooks: books, timedState: c?.timed_state || null, authorNote: c?.author_note || null,
          summary: c?.summary || "", summarySettings: c?.summary_settings || null,
          memoryNotes: Array.isArray(c?.memory_notes) ? c.memory_notes : [],
          templatePreset: c?.template_preset || "chat_completion",
          maxContext: maxCtx, maxResponseTokens: sampler.max_tokens || 512,
          mode: opts.mode || "normal", impersonateHint: opts.impersonateHint || "",
          naturalSettings: nat, presentIds, relationships: getRelationships(c),
          antiRepeatPhrases: opts.antiRepeatPhrases || [],
          storyState: getStoryState(c), recalledMemories: recalled,
        });
    if (!opts.skipSaveLast) S.lastPrompt = built;
    return { built, sampler, nat, groupMembers, presentIds };
  }

  async function sleepPacing(ms) {
    if (!ms || ms <= 0 || S.stopFlag) return;
    await new Promise((resolve) => {
      S.pacingTimer = setTimeout(() => { S.pacingTimer = null; resolve(); }, ms);
    });
  }

  function globalBackgroundModel() {
    return String((state.settings?.agent_prefs || {}).rpBackgroundModel || "").trim();
  }

  function bgModelFor(chat, fallbackModel = "") {
    const c = chat || currentChat();
    return RP().resolveBackgroundModel(c ? getStoryState(c) : null, fallbackModel || state.model || c?.model || "", globalBackgroundModel());
  }

  async function fetchRigModelsForPicker() {
    for (const pth of ["/api/v1/models", "/api/v0/models", "/v1/models"]) {
      try {
        const res = await rigFetch(pth, { timeout: 8000 });
        if (res && res.ok) {
          const parsed = RP().parseLmStudioModels(await res.json());
          if (parsed.length) return parsed;
        }
      } catch {}
    }
    return RP().parseLmStudioModels(Array.isArray(state.models) ? state.models : []);
  }

  async function callSimpleLm(model, messages, { maxTokens = 140, temperature = 0.2, noThink = false, timeoutMs = 0 } = {}) {
    const ctrl = new AbortController();
    S.sideCtrls.add(ctrl);
    S.abortCtrl = S.abortCtrl || null;
    let body = { model, messages, stream: false, temperature, max_tokens: maxTokens };
    // v2.11.1: JSON utility calls ask reasoning models not to think, so the answer isn't lost in <think>.
    if (noThink) body = { ...body, reasoning_effort: "none", messages: messages.map((m, i) => (i === messages.length - 1 && m.role === "user" ? { ...m, content: String(m.content || "") + "\n/no_think" } : m)) };
    const timer = timeoutMs > 0 ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    let res;
    try {
      const send = (b) => rigFetch("/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b), signal: ctrl.signal });
      res = await RP().fetchNormalizedChat(send, body, ctrl.signal);
      if (!res.ok && noThink && (res.status === 400 || res.status === 422)) {
        const { reasoning_effort, ...plain } = body;
        res = await RP().fetchNormalizedChat(send, plain, ctrl.signal);
      }
    }
    finally { if (timer) clearTimeout(timer); S.sideCtrls.delete(ctrl); }
    if (!res.ok) throw new Error("LM HTTP " + res.status);
    const j = await res.json();
    const msg = j?.choices?.[0]?.message || {};
    const content = String(msg.content || "");
    return content.trim() ? content : String(msg.reasoning || msg.reasoning_content || "");
  }


  function showEmptyReplyNotice(speaker) {
    const box = $("#messages");
    if (!box || !S.active) return;
    const old = document.getElementById("rp-empty-reply");
    if (old) old.remove();
    const row = document.createElement("div");
    row.id = "rp-empty-reply";
    row.className = "rp-msg system";
    row.setAttribute("role", "alert");
    const name = speaker?.name || "Character";
    row.innerHTML = '<div class="rp-msg-main"><div class="rp-msg-body">' + esc(name) + ' returned an empty reply (only reasoning, no visible text). It was not saved.</div><button type="button" class="btn small" id="rp-empty-retry">Retry</button></div>';
    box.appendChild(row);
    row.querySelector("#rp-empty-retry").addEventListener("click", () => {
      row.remove();
      runGeneration(speaker ? { speakerChar: speaker } : {}).catch(() => {});
    });
    L.followIfAtBottom(true);
  }

  async function repairDirectReply({ rawOut, messages, sampler, streamRow, cleanerOpts, speaker, members, nat, model }) {
    const clean = (raw) => {
      let text = raw || "", thought = "";
      const exThink = String(raw || "");
      if (cleanerOpts.enabled) {
        const cleaned = RP().cleanReplyText(raw, { ...cleanerOpts, trimIncomplete: nat.trimIncomplete !== false });
        text = cleaned.text; thought = cleaned.thought;
      } else if (nat.perCharKnowledge && nat.privateThoughts) {
        const ex = RP().extractThought(raw);
        text = ex.publicText; thought = ex.thought;
      }
      // Keep reasoning prefix out of the visible check.
      const visibleSource = text;
      return { text, thought, empty: RP().isEmptyVisibleReply(visibleSource), raw };
    };
    let cur = clean(rawOut);
    let usedMessages = messages;
    if (cur.empty && !S.stopFlag) {
      const baseMax = Number(sampler?.max_tokens) > 0 ? Number(sampler.max_tokens) : 512;
      const retrySampler = { ...sampler, max_tokens: Math.min(4096, Math.max(baseMax + 512, Math.round(baseMax * 2))) };
      paintStreamRow(streamRow, "Retrying empty reply…", "");
      const retryOut = await streamDirectLm(model, messages, retrySampler, streamRow, cleanerOpts);
      const c2 = clean(retryOut);
      if (!c2.empty) { rawOut = retryOut; cur = c2; }
    }
    if (!cur.empty && nat.identityCheck !== false && speaker && members && members.length > 1 && !S.stopFlag) {
      const others = members.filter((m) => m.id !== speaker.id).map((m) => m.name);
      const bleed = RP().detectIdentityBleed(cur.text, { speakerName: speaker.name, otherNames: others });
      if (bleed.bleed) {
        paintStreamRow(streamRow, "Regenerating as " + speaker.name + "…", "");
        const retryMsgs = RP().identityRetryMessages(messages, speaker.name, bleed.otherName);
        const retryOut = await streamDirectLm(model, retryMsgs, sampler, streamRow, cleanerOpts);
        const c2 = clean(retryOut);
        if (!c2.empty) {
          const again = RP().detectIdentityBleed(c2.text, { speakerName: speaker.name, otherNames: others });
          if (!again.bleed) { rawOut = retryOut; cur = c2; }
        }
      }
    }
    let saveSp = speaker;
    if (!cur.empty && speaker && members && members.length > 1 && cleanerOpts.enabled) {
      const cleaned = RP().cleanReplyText(cur.text, { ...cleanerOpts, trimIncomplete: false });
      if (cleaned.leadingOtherName) {
        const rr = RP().rerouteLeadingOtherSpeaker(cleaned, { speaker, members });
        if (rr.rerouted) { saveSp = rr.speaker; cur.text = rr.text; }
      }
    }
    return { text: cur.text, thought: cur.thought, empty: cur.empty, speaker: saveSp };
  }


  // v2.10.1: a roleplay start can race the previous reply (stream dropped, page reloaded, or an older
  // helper that still answers 409). Wait for that chat's active run and retry instead of showing a failure.
  function isRunConflict(e) {
    return e && (e.status === 409 || /already has a run in progress/i.test(String(e.message || "")));
  }
  async function activeRoleplayRun(convId) {
    const { runs } = await rigApi("/api/runs", { timeout: 8000 });
    return (runs || []).find((r) => r.convId === convId && (r.status === "running" || r.status === "waiting") && !String(r.id || "").endsWith("-bg")) || null;
  }
  async function startRoleplayRun(payload) {
    const clientId = payload.clientId || (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
    const body = JSON.stringify({ ...payload, clientId });
    let delay = 400;
    const deadline = Date.now() + 10 * 60 * 1000;
    for (;;) {
      try {
        return await rigApi("/api/runs", { method: "POST", timeout: 20000, headers: vaultHeaders(), body });
      } catch (e) {
        if (!isRunConflict(e) || S.stopFlag || Date.now() > deadline) {
          if (isRunConflict(e)) {
            const quiet = new Error("Waiting for the previous reply to finish.");
            quiet.rpConflict = true;
            throw quiet;
          }
          throw e;
        }
        showTyping({ speakerId: null, speakerName: "", label: "Waiting for the previous reply…" });
        const until = Date.now() + delay;
        while (Date.now() < until && !S.stopFlag) await new Promise((res) => setTimeout(res, 150));
        try {
          const active = await activeRoleplayRun(payload.convId);
          if (active && Date.now() < deadline) {
            // Still busy: keep waiting. The retry below starts only once the chat is free,
            // unless a newer helper queued this start itself (then POST succeeds).
          }
        } catch {}
        delay = Math.min(2000, Math.round(delay * 1.5));
      }
    }
  }

  async function runGeneration({ speakerChar = null, mode = "normal", swipeMsg = null, continueMsg = null, impersonateHint = "", whisperToId = null, allowProactive = false } = {}) {
    const optsWhisperToId = whisperToId;
    const c = currentChat();
    if (!c) { toast("Select or create a character first.", true); return false; }
    if (S.generating) return false;
    if (!baseUrl()) { openSettings(); toast("Add your rig address first", true); return false; }
    const model = state.model || c.model;
    if (!model) { openModelMenu(); toast("Pick a model first", true); return false; }

    const grp = currentGroup();
    const nat = getNaturalSettings(c, grp);
    const charsById = new Map(S.characters.map((x) => [x.id, x]));

    if (grp && mode === "normal" && !swipeMsg && !continueMsg && !optsWhisperToId) {
      if (grp.activation_strategy === "manual" && !speakerChar) {
        toast("Manual turn order: tap a character avatar above to pick who speaks next.");
        return false;
      }
      const presentSet = getPresentIds(grp, c);
      if (speakerChar && nat.scenePresence && !presentSet.has(speakerChar.id)) {
        toast(speakerChar.name + " is absent from the scene — tap their presence dot to bring them back.");
        return false;
      }
      return runGroupTurnPlan({ c, grp, nat, model, charsById, forceSpeaker: speakerChar, allowProactive: allowProactive || !!S.autoRunning, allowWorldEvent: true });
    }

    let speaker = speakerChar;
    if (!speaker && mode !== "impersonate") {
      speaker = grp ? RP().pickNextSpeaker(grp, charsById, S.messages, { presentIds: nat.scenePresence ? getPresentIds(grp, c) : null }) : currentChar();
    }
    if (!speaker && mode !== "impersonate") { toast("No character available to reply.", true); return false; }

    const messagesOverride = swipeMsg ? S.messages.filter((m) => m.id !== swipeMsg.id) : S.messages;
    const persona = activePersona();
    const stNowGen = getStoryState(c);
    const useSingleNarrator = !grp && stNowGen.settings.narratorMode && mode === "normal" && !swipeMsg && !continueMsg && !optsWhisperToId;
    const { built: charBuilt, sampler, groupMembers, presentIds } = buildPromptForSpeaker(speaker || currentChar(), { mode, impersonateHint, messagesOverride });
    const effectiveSampler = useSingleNarrator ? RP().resolveNarratorSampler(sampler) : sampler;
    const built = useSingleNarrator
      ? RP().buildNarratorPrompt({
          character: speaker || currentChar(), persona, messages: messagesOverride, lorebooks: getActiveLorebooks(),
          timedState: c?.timed_state || null, authorNote: c?.author_note || null,
          summary: c?.summary || "", memoryNotes: Array.isArray(c?.memory_notes) ? c.memory_notes : [],
          storyState: stNowGen, maxContext: roleplayContextLength(c),
          maxResponseTokens: effectiveSampler.max_tokens,
        })
      : charBuilt;
    const userName = persona?.name || "User";
    const otherNames = grp ? groupMembers.filter((m) => m.id !== speaker?.id).map((m) => m.name) : [];
    const mergedSampler = {
      ...effectiveSampler,
      stop: [...(Array.isArray(sampler.stop) ? sampler.stop : []), ...(built.naturalMeta?.stopStrings || [])].slice(0, 8),
    };

    S.generating = true;
    S.stopFlag = false;
    S.speakingCharId = speaker?.id || null;
    S.streamText = ""; S.streamReasoning = "";
    renderBar();
    updateSend();

    const targetName = mode === "impersonate" ? userName : (useSingleNarrator ? "Narrator" : (speaker?.name || "Character"));
    const targetAv = mode === "impersonate" ? (persona?.avatar || "") : (speaker?.avatar || "");
    if (nat.typingAndPacing) showTyping({ speakerId: speaker?.id || null, speakerName: targetName, avatar: targetAv });

    const streamRow = createStreamingRow(targetName, targetAv, mode === "impersonate");
    if (S.active) $("#messages").appendChild(streamRow);
    S.streamMsgEl = streamRow;
    renderTyping();
    L.followIfAtBottom(true);

    const seq = S.messages.length ? (Math.max(...S.messages.map((m) => Number(m.seq) || 0)) + 1) : 0;
    let finalText = "";
    let finalThought = "";
    let savedViaRun = false;

    try {
      if (rigRunsUsable()) {
        const rpMeta = {
          role: mode === "impersonate" ? "user" : "assistant",
          speakerId: mode === "impersonate" ? null : (speaker?.id || null),
          speakerName: targetName, userName, otherNames, seq,
          naturalSettings: nat,
          privateChat: !!(nat.separateChats && grp && mode === "normal"),
          ...(optsWhisperToId ? { whisperToId: optsWhisperToId } : {}),
          ...(presentIds ? { witnesses: presentIds } : {}),
          storyPostTurn: (!swipeMsg && !continueMsg && mode === "normal") ? {
            storyState: getStoryState(c),
            messages: S.messages,
            characters: getChatCharacters(c, grp),
            presentIds: grp ? [...getPresentIds(grp, c)] : (speaker ? [speaker.id] : []),
            whisperToId: optsWhisperToId || null,
            allowProactive: !!S.autoRunning,
            allowWorldEvent: true,
          } : null,
          ...(swipeMsg ? { swipeMsgId: swipeMsg.id, prevSwipes: swipeMsg.swipes || [RP().activeSwipeText(swipeMsg)], prevExtra: swipeMsg.extra || {} } : {}),
          ...(continueMsg ? { continueMsgId: continueMsg.id, prevSwipes: continueMsg.swipes || [RP().activeSwipeText(continueMsg)], continueSwipeId: Number(continueMsg.swipe_id) || 0 } : {}),
        };
        const started = await startRoleplayRun({
            kind: "roleplay", convId: c.id, model, effort: state.effort || null,
            messages: built.messages, sampler: mergedSampler, rp: rpMeta,
            session: await sessionPayload(),
        });
        const runId = started.run?.id || started.id;
        S.activeRunId = runId;
        const res = await consumeRoleplayRun(runId, streamRow);
        finalText = res.content || "";
        if (res.rpmsg) {
          savedViaRun = true;
          if (res.rpmsg.mode === "swipe" && swipeMsg) {
            swipeMsg.swipes = res.rpmsg.swipes; swipeMsg.swipe_id = res.rpmsg.swipe_id;
            if (res.rpmsg.extra) swipeMsg.extra = res.rpmsg.extra;
          } else if (res.rpmsg.mode === "continue" && continueMsg) {
            continueMsg.swipes = res.rpmsg.swipes;
          } else if (res.rpmsg.row) {
            if (!byId(S.messages, res.rpmsg.row.id)) S.messages.push(res.rpmsg.row);
          }
        }
      } else {
        const cleanerOpts = (nat.cleanerReplies && mode !== "impersonate")
          ? { enabled: true, speakerName: targetName, userName, otherNames, stopAtOtherSpeakers: nat.stopAtOtherSpeakers !== false, stripLeadingName: nat.stripLeadingName !== false }
          : { enabled: false };
        const rawOut = await streamDirectLm(model, built.messages, mergedSampler, streamRow, cleanerOpts);
        if (mode !== "impersonate" && !swipeMsg && !continueMsg) {
          const repaired = await repairDirectReply({ rawOut, messages: built.messages, sampler: mergedSampler, streamRow, cleanerOpts, speaker, members: grp ? groupMembers : [], nat, model });
          finalText = repaired.text; finalThought = repaired.thought;
          if (repaired.speaker) speaker = repaired.speaker;
          if (repaired.empty) {
            showEmptyReplyNotice(speaker);
            finalText = "";
          }
        } else if (cleanerOpts.enabled) {
          const cleaned = RP().cleanReplyText(rawOut, { ...cleanerOpts, trimIncomplete: nat.trimIncomplete !== false });
          finalText = cleaned.text; finalThought = cleaned.thought;
        } else if (nat.perCharKnowledge && nat.privateThoughts && mode !== "impersonate") {
          const ex = RP().extractThought(rawOut);
          finalText = ex.publicText; finalThought = ex.thought;
        } else {
          finalText = rawOut;
        }
      }

      if (!savedViaRun && finalText.trim()) {
        if (swipeMsg) {
          const upd = RP().addSwipe(swipeMsg, finalText);
          const nextExtra = { ...(swipeMsg.extra || {}) };
          if (finalThought) {
            const th = Array.isArray(nextExtra.thoughts) ? nextExtra.thoughts.slice() : new Array(upd.swipes.length - 1).fill("");
            th[upd.swipe_id] = finalThought;
            nextExtra.thoughts = th;
          }
          await patchRpMessage(swipeMsg.id, { swipes: upd.swipes, swipe_id: upd.swipe_id, extra: nextExtra });
        } else if (continueMsg) {
          const swipes = (continueMsg.swipes || [RP().activeSwipeText(continueMsg)]).slice();
          const idx = Math.max(0, Math.min(swipes.length - 1, Number(continueMsg.swipe_id) || 0));
          swipes[idx] = (swipes[idx] || "") + (swipes[idx] ? " " : "") + finalText;
          await patchRpMessage(continueMsg.id, { swipes });
        } else {
          const extra = { model };
          if (finalThought) extra.thoughts = [finalThought];
          await insertRpMessage({
            role: mode === "impersonate" ? "user" : "assistant",
            speaker_id: mode === "impersonate" ? null : (speaker?.id || null),
            speaker_name: mode === "impersonate" ? targetName : (speaker?.name || targetName), content: finalText, extra,
          });
        }
      }

      if (built.lorebookResult?.nextTimedState) {
        await patchChat(c.id, { timed_state: built.lorebookResult.nextTimedState, model });
      }
      const sumCfg = c.summary_settings || { auto: true, every: 12, position: "in_system", depth: 4 };
      const sumCheck = RP().shouldSummarize(S.messages, { summaryUpToId: c.summary_up_to_id, every: sumCfg.every || 12, auto: sumCfg.auto !== false });
      if (sumCheck.needed) runRollingSummary(c, sumCheck.slice, sumCheck.upToId).catch(() => {});
      return true;
    } catch (e) {
      if (e.name !== "AbortError" && !e.rpConflict) toast("Generation failed: " + (e.message || e), true);
      return false;
    } finally {
      S.generating = false; S.activeRunId = null; S.abortCtrl = null; S.speakingCharId = null;
      hideTyping();
      if (S.streamMsgEl) { S.streamMsgEl.remove(); S.streamMsgEl = null; }
      renderMessages();
      renderBar();
      updateSend();
      renderQueuePill();
      L.followIfAtBottom(true);
      scheduleStoryRefresh(c.id);
      if (!S.drainingQueue && !S.stopFlag && S.queue.length && currentGroup()) setTimeout(() => { drainQueue().catch(() => {}); }, 0);
      else if (!S.drainingQueue && !S.stopFlag && S.queue.length) setTimeout(() => { drainQueue().catch(() => {}); }, 0);
    }
  }

  async function runGroupTurnPlan({ c, grp, nat, model, charsById, forceSpeaker = null, allowProactive = false, allowWorldEvent = false }) {
    const optsAllowProactive = allowProactive;
    const optsAllowWorldEvent = allowWorldEvent;
    const persona = activePersona();
    const userName = persona?.name || "User";
    const sampler = getSamplerConfig(c);
    const maxCtx = roleplayContextLength(c);
    const books = getActiveLorebooks();
    const presentIds = [...getPresentIds(grp, c)];
    const relationships = getRelationships(c);
    const nextSeq = S.messages.length ? (Math.max(...S.messages.map((m) => Number(m.seq) || 0)) + 1) : 0;

    S.generating = true;
    S.stopFlag = false;
    S.speakingCharId = forceSpeaker?.id || null;
    renderBar();
    updateSend();

    try {
      if (rigRunsUsable()) {
        if (nat.typingAndPacing) {
          showTyping(forceSpeaker
            ? { speakerId: forceSpeaker.id, speakerName: forceSpeaker.name, avatar: forceSpeaker.avatar || "" }
            : { speakerId: null, speakerName: "", label: "Deciding who speaks…" });
        }
        const memberChars = (grp.members || []).map((m) => byId(S.characters, m.character_id)).filter(Boolean);
        const turnPlan = {
          group: grp, characters: memberChars, presentIds, naturalSettings: nat, naturalState: getNaturalState(c),
          messages: S.messages, persona, lorebooks: books, timedState: c.timed_state || null,
          authorNote: c.author_note || null, summary: c.summary || "", summarySettings: c.summary_settings || null,
          memoryNotes: Array.isArray(c.memory_notes) ? c.memory_notes : [], relationships,
          templatePreset: c.template_preset || "chat_completion", maxContext: maxCtx, nextSeq,
          loadedContext: loadedContextLength(), contextOverride: Number(getStorySettings(c)?.contextSize) || 0,
          forceSpeakerId: forceSpeaker?.id || null,
          storyState: getStoryState(c),
          memoriesByChar: getMemoriesByCharMap(),
          allowProactive: !!S.autoRunning || !!optsAllowProactive,
          allowWorldEvent: !!optsAllowWorldEvent,
        };
        const started = await startRoleplayRun({
            kind: "roleplay", convId: c.id, model, effort: state.effort || null,
            sampler, rp: { turnPlan },
            session: await sessionPayload(),
        });
        const runId = started.run?.id || started.id;
        S.activeRunId = runId;
        await consumeRoleplayTurnRun(runId, c);
      } else {
        await runGroupTurnDirect({ c, grp, nat, model, charsById, forceSpeaker, sampler, persona, userName, presentIds, relationships });
        if (!S.stopFlag && nat.followUps && !getStoryState(c).settings.narratorMode && S.messages.some((m) => m.role === "assistant" && m.speaker_id && m.chat_id === c.id)) {
          const lastUserIdx = S.messages.map((m) => m.role).lastIndexOf("user");
          if (S.messages.slice(lastUserIdx + 1).some((m) => m.role === "assistant" && m.speaker_id)) {
            await runFollowUpsDirect({ c, grp, nat, model, sampler, persona, userName, presentIds: [...getPresentIds(grp, c)] });
          }
        }
      }

      const lastAsst = [...S.messages].reverse().find((m) => m.role === "assistant" && m.speaker_id);
      const inspChar = (lastAsst && byId(S.characters, lastAsst.speaker_id)) || forceSpeaker || byId(S.characters, (grp.members || [])[0]?.character_id);
      if (inspChar) buildPromptForSpeaker(inspChar, { mode: "normal" });

      const sumCfg = c.summary_settings || { auto: true, every: 12, position: "in_system", depth: 4 };
      const sumCheck = RP().shouldSummarize(S.messages, { summaryUpToId: c.summary_up_to_id, every: sumCfg.every || 12, auto: sumCfg.auto !== false });
      if (sumCheck.needed) runRollingSummary(c, sumCheck.slice, sumCheck.upToId).catch(() => {});
      return !S.stopFlag;
    } catch (e) {
      if (e.name !== "AbortError" && !e.rpConflict) toast("Generation failed: " + (e.message || e), true);
      return false;
    } finally {
      S.generating = false; S.activeRunId = null; S.abortCtrl = null; S.speakingCharId = null;
      if (S.pacingTimer) { clearTimeout(S.pacingTimer); S.pacingTimer = null; }
      hideTyping();
      if (S.streamMsgEl) { S.streamMsgEl.remove(); S.streamMsgEl = null; }
      renderMessages();
      renderBar();
      updateSend();
      renderQueuePill();
      L.followIfAtBottom(true);
      scheduleStoryRefresh(c.id);
      if (!S.drainingQueue && !S.stopFlag && S.queue.length) setTimeout(() => { drainQueue().catch(() => {}); }, 0);
    }
  }

  async function consumeRoleplayTurnRun(runId, chat) {
    const ctrl = new AbortController();
    S.abortCtrl = ctrl;
    let afterSeq = 0, sawEnd = false;
    let buf = "", curContent = "", curReasoning = "", errMsg = null;
    for (;;) {
    let res;
    try {
      res = await fetch(L.rigBase + "/api/runs/" + encodeURIComponent(runId) + "/events?after=" + afterSeq, {
        headers: { Authorization: "Bearer " + helperToken(), ...vaultHeaders() },
        signal: ctrl.signal,
      });
    } catch (e) {
      if (e.name === "AbortError" || S.stopFlag) throw e;
      res = null;
    }
    if (res && !res.ok) throw new Error("Run stream HTTP " + res.status);
    const reader = res && res.body ? res.body.getReader() : null;
    const dec = new TextDecoder();
    buf = "";
    while (true) {
      if (!reader) break;
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
        let evData = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("data:")) evData += line.slice(5).trim();
        }
        if (!evData) continue;
        let env = null; try { env = JSON.parse(evData); } catch { continue; }
        if (Number.isFinite(env.seq)) afterSeq = Math.max(afterSeq, env.seq);
        const evType = env.type || "";
        const j = env.data || {};
        if (evType === "rpdecision") {
          S.lastDecision = j;
          if (chat) {
            chat.natural_state = { ...(chat.natural_state || {}), last_decision: j, ...(Array.isArray(j.presentIds) ? { present_ids: j.presentIds } : {}) };
          }
          renderBar();
        } else if (evType === "rpnoreply") {
          hideTyping();
          toast("No one spoke" + (j.reason ? " (" + j.reason + ")" : ""));
        } else if (evType === "rptyping") {
          S.speakingCharId = j.speakerId || null;
          renderBar();
          if (getNaturalSettings().typingAndPacing) {
            showTyping({ speakerId: j.speakerId || null, speakerName: j.speakerName || "", avatar: j.avatar || "", label: j.label || "" });
          }
        } else if (evType === "rpturn") {
          if (S.streamMsgEl) { S.streamMsgEl.remove(); S.streamMsgEl = null; }
          curContent = ""; curReasoning = "";
          S.speakingCharId = j.speakerId || null;
          const row = createStreamingRow(j.speakerName || "Character", j.avatar || "", false);
          if (S.active) $("#messages").appendChild(row);
          S.streamMsgEl = row;
          renderTyping();
          renderBar();
          L.followIfAtBottom(true);
        } else if (evType === "rpretry") {
          curContent = ""; curReasoning = "";
          if (S.streamMsgEl) paintStreamRow(S.streamMsgEl, "Rephrasing…", "");
        } else if (evType === "delta") {
          curContent += j.content || ""; curReasoning += j.reasoning || "";
          if (S.streamMsgEl) paintStreamRow(S.streamMsgEl, curContent, curReasoning);
        } else if (evType === "rpmsg") {
          if (S.streamMsgEl) { S.streamMsgEl.remove(); S.streamMsgEl = null; }
          curContent = ""; curReasoning = "";
          if (j.row && !byId(S.messages, j.row.id)) S.messages.push(j.row);
          renderMessages();
          renderTyping();
          L.followIfAtBottom(true);
        } else if (evType === "rpqueue") {
          S.helperQueue = j;
          renderQueueIndicator();
                } else if (evType === "rpfollowup") {
          S.lastFollowUp = j;
          if (chat) chat.natural_state = { ...(chat.natural_state || {}), last_followup: j };
        } else if (evType === "rpprivate") {
          applyPrivateChatEvent(j);
        } else if (evType === "rpstory") {
          if (chat && j.storyState) {
            const localView = chat.story_state?.settings?.viewMode;
            chat.story_state = j.storyState;
            if (localView && chat.story_state.settings) chat.story_state = { ...chat.story_state, settings: { ...chat.story_state.settings, viewMode: localView } };
          }
          if (Array.isArray(j.relationships) && chat) chat.natural_state = { ...(chat.natural_state || {}), relationships: j.relationships };
          if (Array.isArray(j.newMemories) && j.newMemories.length && chat) loadChatMemories(chat.id).catch(() => {});
          if (Array.isArray(j.createdNpcs) && j.createdNpcs.length) {
            reloadChatLorebooks().catch(() => {});
            toast("NPC saved to lorebook: " + j.createdNpcs.map((n) => n.name).join(", "));
          }
          renderBar();
        } else if (evType === "rpsilent") {
          hideTyping();
          if (getStoryState(chat).settings.viewMode === "author" && j.speakerName && j.thought) {
            toast("💭 " + j.speakerName + " (silent thought): " + String(j.thought).slice(0, 120));
          }
        } else if (evType === "rpempty") {
          const sp = j.speakerId ? byId(S.characters, j.speakerId) : null;
          showEmptyReplyNotice(sp || (j.speakerName ? { name: j.speakerName, id: j.speakerId } : null));
        } else if (evType === "error") {
          errMsg = j.message || "Generation error";
        } else if (evType === "end") {
          sawEnd = true;
          if (errMsg) throw new Error(errMsg);
          return;
        }
      }
    }
    if (sawEnd) { if (errMsg) throw new Error(errMsg); return; }
    if (S.stopFlag) { if (errMsg) throw new Error(errMsg); return; }
    let live = null;
    try { live = (await rigApi("/api/runs/" + encodeURIComponent(runId), { timeout: 8000 })).run; } catch { live = null; }
    if (live && (live.status === "running" || live.status === "waiting")) {
      await new Promise((res) => setTimeout(res, 600));
      continue;
    }
    if (errMsg) throw new Error(errMsg);
    return;
    }
  }

  async function runGroupTurnDirect({ c, grp, nat, model, charsById, forceSpeaker, sampler, persona, userName, presentIds }) {
    const allMemberIds = (grp.members || []).filter((m) => !m.muted && charsById.has(m.character_id)).map((m) => m.character_id);
    let curPresent = presentIds.slice();
    let speakers = [];
    let decision = null;
    const strategy = grp.activation_strategy || "natural_smart";
    const useSmart = !forceSpeaker && (strategy === "natural_smart" || (strategy === "natural" && nat.smartSpeaker));

    if (forceSpeaker) {
      speakers = [forceSpeaker];
      decision = { mode: "manual", speakerIds: [forceSpeaker.id], speakerNames: [forceSpeaker.name], reason: "Manually selected", events: [], fallback: false, presentIds: curPresent, at: new Date().toISOString() };
    } else if (useSmart) {
      if (nat.typingAndPacing) showTyping({ label: "Deciding who speaks…" });
      const decPrompt = RP().buildSpeakerDecisionPrompt({ group: grp, charactersById: charsById, presentIds: curPresent, messages: S.messages, persona, settings: nat });
      let parsed = null;
      try {
        const raw = await callSimpleLm(bgModelFor(c, model), decPrompt.messages, { maxTokens: 110, temperature: 0.2, noThink: true });
        parsed = RP().parseSpeakerDecision(raw, {
          presentChars: decPrompt.presentChars, allChars: decPrompt.allChars, maxSpeakers: decPrompt.cap,
          allowNoReply: nat.allowNoReply, forceAtLeastOne: decPrompt.mustReply, multiReply: nat.multiReply,
          autoDetectPresence: nat.scenePresence && nat.autoDetectPresence,
        });
      } catch (e) {
        if (S.stopFlag || e.name === "AbortError") return;
        parsed = { ok: false, needsFallback: true, speakers: [], speakerIds: [], speakerNames: [], reason: "Fallback (" + (e.message || e) + ")", events: [], raw: "" };
      }
      if (nat.scenePresence && nat.autoDetectPresence && parsed.events?.length) {
        for (const ev of parsed.events) curPresent = RP().applyPresenceEvent(curPresent, allMemberIds, ev.charId, ev.action);
      }
      if (parsed.needsFallback) {
        const fb = RP().pickNextSpeaker(grp, charsById, S.messages, { presentIds: nat.scenePresence ? curPresent : null });
        speakers = fb ? [fb] : [];
        decision = { mode: "smart", speakerIds: speakers.map((x) => x.id), speakerNames: speakers.map((x) => x.name), reason: parsed.reason || "Fallback to Natural", events: parsed.events || [], raw: parsed.raw || "", promptPreview: decPrompt.promptPreview, fallback: true, presentIds: curPresent, at: new Date().toISOString() };
      } else {
        speakers = parsed.speakers;
        decision = { mode: "smart", speakerIds: parsed.speakerIds, speakerNames: parsed.speakerNames, reason: parsed.reason || "", events: parsed.events || [], raw: parsed.raw || "", promptPreview: decPrompt.promptPreview, fallback: false, presentIds: curPresent, at: new Date().toISOString() };
      }
    } else {
      const sp = RP().pickNextSpeaker(grp, charsById, S.messages, { presentIds: nat.scenePresence ? curPresent : null });
      speakers = sp ? [sp] : [];
      decision = { mode: strategy, speakerIds: speakers.map((x) => x.id), speakerNames: speakers.map((x) => x.name), reason: "Rule-based (" + strategy + ")", events: [], fallback: false, presentIds: curPresent, at: new Date().toISOString() };
    }

    S.lastDecision = decision;
    await saveNaturalState(c.id, { present_ids: curPresent, last_decision: decision });
    renderBar();

    if (!speakers.length) {
      hideTyping();
      toast("No one spoke" + (decision.reason ? " (" + decision.reason + ")" : ""));
      return;
    }

    let prevReply = "";
    for (let i = 0; i < speakers.length; i++) {
      if (S.stopFlag) break;
      const sp = speakers[i];
      if (i > 0 && nat.typingAndPacing) {
        const delayMs = RP().computePacingDelay(prevReply, nat, { isGroup: true });
        if (delayMs > 0) {
          S.speakingCharId = sp.id;
          renderBar();
          showTyping({ speakerId: sp.id, speakerName: sp.name, avatar: sp.avatar || "" });
          await sleepPacing(delayMs);
          if (S.stopFlag) break;
        }
      }
      S.speakingCharId = sp.id;
      renderBar();
      if (nat.typingAndPacing) showTyping({ speakerId: sp.id, speakerName: sp.name, avatar: sp.avatar || "" });

      let { built, groupMembers } = buildPromptForSpeaker(sp, { mode: "normal" });
      const otherNames = groupMembers.filter((m) => m.id !== sp.id).map((m) => m.name);
      const mergedSampler = { ...sampler, stop: [...(Array.isArray(sampler.stop) ? sampler.stop : []), ...(built.naturalMeta?.stopStrings || [])].slice(0, 8) };
      const cleanerOpts = nat.cleanerReplies
        ? { enabled: true, speakerName: sp.name, userName, otherNames, stopAtOtherSpeakers: nat.stopAtOtherSpeakers !== false, stripLeadingName: nat.stripLeadingName !== false }
        : { enabled: false };

      const streamRow = createStreamingRow(sp.name, sp.avatar || "", false);
      if (S.active) $("#messages").appendChild(streamRow);
      S.streamMsgEl = streamRow;
      renderTyping();
      L.followIfAtBottom(true);

      let rawOut = await streamDirectLm(model, built.messages, mergedSampler, streamRow, cleanerOpts);
      if (S.stopFlag) break;

      if (nat.cleanerReplies && nat.dedupPhrases && rawOut) {
        const recentAsst = S.messages.filter((m) => m.role === "assistant" && !m.hidden).slice(-6).map((m) => RP().activeSwipeText(m));
        const rep = RP().detectRepeatedPhrases(rawOut, recentAsst);
        if (rep.hasRepetition && rep.phrases.length) {
          ({ built } = buildPromptForSpeaker(sp, { mode: "normal", antiRepeatPhrases: rep.phrases }));
          paintStreamRow(streamRow, "Rephrasing…", "");
          const retryOut = await streamDirectLm(model, built.messages, mergedSampler, streamRow, cleanerOpts);
          if (retryOut && retryOut.trim()) rawOut = retryOut;
        }
      }

      let directRaw = rawOut;
      let directThought = "";
      if (nat.separateChats) {
        const parsedPriv = RP().parsePrivateChatReply(rawOut);
        directRaw = parsedPriv.reply;
        directThought = parsedPriv.thought;
      }
      const repaired = await repairDirectReply({ rawOut: directRaw, messages: built.messages, sampler: mergedSampler, streamRow, cleanerOpts, speaker: sp, members: groupMembers, nat, model });
      let finalText = repaired.text, thought = [directThought, repaired.thought].filter(Boolean).join("\n\n");
      let saveSp = repaired.speaker || sp;
      if (S.streamMsgEl) { S.streamMsgEl.remove(); S.streamMsgEl = null; }
      if (repaired.empty) {
        showEmptyReplyNotice(sp);
        continue;
      }

      if (S.streamMsgEl) { S.streamMsgEl.remove(); S.streamMsgEl = null; }
      if (finalText.trim()) {
        const extra = { model };
        if (nat.scenePresence) extra.witnesses = curPresent.slice();
        if (thought && !nat.separateChats) extra.thoughts = [thought];
        if (i === 0 && decision) extra.speaker_decision = { speakers: decision.speakerNames, reason: decision.reason, events: decision.events, mode: decision.mode, fallback: decision.fallback };
        if (nat.separateChats) extra.private_chat = true;
        const savedRow = await insertRpMessage({ role: "assistant", speaker_id: saveSp.id, speaker_name: saveSp.name, content: finalText, extra });
        if (nat.separateChats && savedRow && uid()) {
          await seedPrivateChatsForCurrentChat(c, grp);
          const nowIso = new Date().toISOString();
          const spSlot = S.privateChats.get(saveSp.id) || { meta: { chat_id: c.id, character_id: saveSp.id, summary: "", summary_up_to_seq: -1 }, entries: [] };
          const nextSeq = spSlot.entries.length ? (Math.max(...spSlot.entries.map((e) => Number(e.seq) || 0)) + 1) : 0;
          const turnRow = { user_id: uid(), chat_id: c.id, character_id: saveSp.id, seq: nextSeq, kind: "turn", main_msg_id: savedRow.id, speaker_name: saveSp.name, content: finalText, thought, drafts: [], recalled_memories: [], extra: { model }, created_at: nowIso };
          spSlot.entries.push(turnRow);
          S.privateChats.set(saveSp.id, spSlot);
          const existingByChar = new Map([...S.privateChats.entries()].map(([cid, v]) => [cid, v.entries]));
          const prop = RP().propagateMainMessageToPrivateChats(savedRow, groupMembers, { userName, charsById, presenceStates: getStoryState(c).presence_states || {}, existingByChar, skipCharIds: [saveSp.id] });
          const toIns = [turnRow, ...prop.entries.map((pe) => ({ user_id: uid(), chat_id: c.id, character_id: pe.character_id, seq: pe.seq, kind: pe.kind, main_msg_id: pe.main_msg_id, speaker_name: pe.speaker_name, content: pe.content, thought: "", drafts: [], recalled_memories: [], extra: pe.extra || {}, created_at: nowIso }))];
          for (const pe of prop.entries) { const sl = S.privateChats.get(pe.character_id); if (sl) sl.entries.push(pe); }
          try { await sb.from("rp_private_messages").insert(toIns); } catch {}
          renderBar();
        }
        renderMessages();
        renderTyping();
        L.followIfAtBottom(true);
        prevReply = finalText;
      }
      if (built.lorebookResult?.nextTimedState) {
        await patchChat(c.id, { timed_state: built.lorebookResult.nextTimedState, model });
      }
    }
  }

  async function consumeRoleplayRun(runId, streamRow) {
    const ctrl = new AbortController();
    S.abortCtrl = ctrl;
    let afterSeq = 0, sawEnd = false;
    let buf = "", content = "", reasoning = "", rpmsg = null, errMsg = null;
    for (;;) {
    let res;
    try {
      res = await fetch(L.rigBase + "/api/runs/" + encodeURIComponent(runId) + "/events?after=" + afterSeq, {
        headers: { Authorization: "Bearer " + helperToken(), ...vaultHeaders() },
        signal: ctrl.signal,
      });
    } catch (e) {
      if (e.name === "AbortError" || S.stopFlag) throw e;
      res = null;
    }
    if (res && !res.ok) throw new Error("Run stream HTTP " + res.status);
    const reader = res && res.body ? res.body.getReader() : null;
    const dec = new TextDecoder();
    buf = "";
    while (true) {
      if (!reader) break;
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
        let evData = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("data:")) evData += line.slice(5).trim();
        }
        if (!evData) continue;
        let env = null; try { env = JSON.parse(evData); } catch { continue; }
        if (Number.isFinite(env.seq)) afterSeq = Math.max(afterSeq, env.seq);
        const evType = env.type || "";
        const j = env.data || {};
        if (evType === "delta") {
          content += j.content || ""; reasoning += j.reasoning || "";
          paintStreamRow(streamRow, content, reasoning);
        } else if (evType === "rpmsg") { rpmsg = j; }
        else if (evType === "rpprivate") { applyPrivateChatEvent(j); }
        else if (evType === "rpstory") {
          const curC = currentChat();
          if (curC && j.storyState) curC.story_state = j.storyState;
          if (Array.isArray(j.relationships) && curC) curC.natural_state = { ...(curC.natural_state || {}), relationships: j.relationships };
          if (Array.isArray(j.newMemories) && j.newMemories.length && curC) loadChatMemories(curC.id).catch(() => {});
          if (Array.isArray(j.createdNpcs) && j.createdNpcs.length) {
            reloadChatLorebooks().catch(() => {});
            toast("NPC saved to lorebook: " + j.createdNpcs.map((n) => n.name).join(", "));
          }
          renderBar();
        }
        else if (evType === "rpsilent") {
          hideTyping();
          const curC = currentChat();
          if (curC && getStoryState(curC).settings.viewMode === "author" && j.speakerName && j.thought) {
            toast("💭 " + j.speakerName + " (silent thought): " + String(j.thought).slice(0, 120));
          }
        }
        else if (evType === "error") { errMsg = j.message || "Generation error"; }
        else if (evType === "end") { sawEnd = true; if (errMsg) throw new Error(errMsg); return { content: (reasoning ? "<think>" + reasoning + "</think>\n\n" : "") + content, rpmsg }; }
      }
    }
    if (sawEnd) {
      if (errMsg) throw new Error(errMsg);
      return { content: (reasoning ? "<think>" + reasoning + "</think>\n\n" : "") + content, rpmsg };
    }
    if (!S.stopFlag) {
      let live = null;
      try { live = (await rigApi("/api/runs/" + encodeURIComponent(runId), { timeout: 8000 })).run; } catch { live = null; }
      if (live && (live.status === "running" || live.status === "waiting")) {
        await new Promise((res) => setTimeout(res, 600));
        continue;
      }
    }
    if (errMsg) throw new Error(errMsg);
    return { content: (reasoning ? "<think>" + reasoning + "</think>\n\n" : "") + content, rpmsg };
    }
  }

  async function streamDirectLm(model, messages, sampler, streamRow, cleanerOpts = { enabled: false }) {
    const ctrl = new AbortController();
    S.abortCtrl = ctrl;
    const body = { model, messages, stream: true, temperature: sampler.temperature, top_p: sampler.top_p, max_tokens: sampler.max_tokens };
    if (Array.isArray(sampler.stop) && sampler.stop.length) body.stop = sampler.stop;
    if (Number.isFinite(Number(sampler.seed)) && Number(sampler.seed) >= 0) body.seed = Number(sampler.seed);
    let templateRetried = false;
    const send = (b) => rigFetch("/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b), signal: ctrl.signal });
    const res = await RP().fetchNormalizedChat((b) => {
      if (send.started) templateRetried = true;
      send.started = true;
      return send(b);
    }, body, ctrl.signal);
    if (!res.ok) throw new Error("LM Studio HTTP " + res.status);
    let reader = res.body.getReader();
    const dec = new TextDecoder();
    const cleaner = cleanerOpts?.enabled ? RP().createStreamCleaner(cleanerOpts) : null;
    let buf = "", content = "", reasoning = "", cutByStop = false, retryTemplate = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          if (retryTemplate) {
            if (templateRetried || ctrl.signal.aborted) throw new Error("LM Studio chat template rejected the message roles.");
            templateRetried = true;
            retryTemplate = false;
            buf = "";
            const retry = await send({ ...body, messages: RP().normalizeChatMessages(messages, { strict: true }) });
            if (!retry.ok) throw new Error("LM Studio HTTP " + retry.status);
            reader = retry.body.getReader();
            continue;
          }
          break;
        }
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const d = line.slice(5).trim(); if (d === "[DONE]") break;
          try {
            const j = JSON.parse(d); const delta = j.choices?.[0]?.delta || {};
            if (j.error && !retryTemplate && RP().isChatTemplateRoleError(j.error)) {
              RP().rememberStrictChatModel(model);
              retryTemplate = true;
              continue;
            }
            if (retryTemplate) continue;
            const c = delta.content || "";
            const rc = delta.reasoning_content || delta.reasoning || "";
            if (rc) reasoning += rc;
            if (cleaner && c) {
              const step = cleaner.push(c);
              content += step.emit;
              if (step.stopped) { cutByStop = true; ctrl.abort(); break; }
            } else {
              content += c;
            }
            paintStreamRow(streamRow, content, reasoning);
          } catch {}
        }
        if (cutByStop) break;
      }
      if (cleaner && !cutByStop) {
        content += cleaner.flush().emit;
        paintStreamRow(streamRow, content, reasoning);
      }
    } catch (e) {
      if (!(cutByStop && e.name === "AbortError")) throw e;
    }
    return (reasoning ? "<think>" + reasoning + "</think>\n\n" : "") + content.trim();
  }

  function stopGeneration() {
    S.stopFlag = true;
    stopAutoMode();
    if (S.pacingTimer) { clearTimeout(S.pacingTimer); S.pacingTimer = null; }
    hideTyping();
    if (S.activeRunId) rigApi("/api/runs/" + encodeURIComponent(S.activeRunId) + "/stop", { method: "POST" }).catch(() => {});
    if (S.abortCtrl) { try { S.abortCtrl.abort(); } catch {} }
    for (const c of S.sideCtrls) { try { c.abort(); } catch {} }
    S.sideCtrls.clear();
  }
  // ---------- Auto Mode for Group Chats ----------
  function startAutoMode() {
    const grp = currentGroup(); if (!grp) return;
    S.autoRunning = true; renderBar();
    const step = async () => {
      if (!S.autoRunning || !S.active) return;
      const ok = await runGeneration({});
      if (!ok || !S.autoRunning) { stopAutoMode(); return; }
      const delay = Math.max(800, Number(grp.auto_delay_ms) || 3500);
      S.autoTimer = setTimeout(step, delay);
    };
    step();
  }
  function stopAutoMode() {
    S.autoRunning = false;
    if (S.autoTimer) { clearTimeout(S.autoTimer); S.autoTimer = null; }
    renderBar();
  }

  // ---------- Rolling Summarization ----------
  async function runRollingSummary(chat, slice, upToId) {
    if (!chat || !slice.length) return;
    const model = bgModelFor(chat, state.model || chat.model); if (!model) return;
    const persona = activePersona();
    const ch = currentChar();
    const sumMsgs = RP().buildSummaryMessages(chat.summary || "", slice, { userName: persona?.name || "User", charName: ch?.name || "Character" });
    try {
      const raw = await callSimpleLm(model, sumMsgs, { maxTokens: 260, temperature: 0.25, noThink: true, timeoutMs: 60000 });
      const text = stripThink(raw || "").trim();
      if (text) {
        await patchChat(chat.id, { summary: text, summary_up_to_id: upToId || chat.summary_up_to_id });
        toast("Story summary updated");
      }
    } catch {}
  }

  // ---------- Scene / Portrait Image Generation via ComfyUI ----------
  async function generateSceneImage(customPrompt = "", targetMsg = null) {
    const c = currentChat(); if (!c) return;
    if (isLocked()) { toast("Unlock Privacy Lock first to generate or view scene images.", true); return; }
    const ch = currentChar();
    let prompt = String(customPrompt || "").trim();
    if (!prompt) {
      const recent = S.messages.slice(-3).map((m) => RP().activeSwipeText(m)).join(" ").slice(0, 400);
      prompt = [ch ? ch.name + ", " + (ch.description || "").slice(0, 180) : "", recent].filter(Boolean).join(". ");
    }
    if (!prompt) { toast("Write a scene description first.", true); return; }
    toast("Generating scene image via ComfyUI…");
    try {
      const res = await fetch(L.rigBase + "/api/images/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + helperToken(), ...vaultHeaders() },
        body: JSON.stringify({ args: { prompt, width: 832, height: 1216 }, convId: c.id }),
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const text = await res.text();
      let result = null;
      for (const line of text.split("\n").filter(Boolean)) {
        try { const j = JSON.parse(line); if (j.type === "result") result = j; } catch {}
      }
      if (!result || !result.ok) throw new Error(result?.content || "Image generation failed");
      const imgMeta = result.image || {};
      let imgUrl = "";
      if (window.LMWComfy?.imageUrl) { try { imgUrl = await window.LMWComfy.imageUrl(imgMeta, "preview"); } catch {} }
      if (!imgUrl && imgMeta.filename) {
        try {
          const vRes = await fetch(L.rigBase + "/api/comfyui/view?filename=" + encodeURIComponent(imgMeta.filename) + "&subfolder=" + encodeURIComponent(imgMeta.subfolder || "") + "&type=" + encodeURIComponent(imgMeta.type || "output"), { headers: { Authorization: "Bearer " + helperToken(), ...vaultHeaders() } });
          if (vRes.ok) imgUrl = URL.createObjectURL(await vRes.blob());
        } catch {}
      }
      if (!imgUrl) imgUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      const sceneEntry = { url: imgUrl, filename: imgMeta.filename || "", vault: imgMeta.vault || "", prompt: prompt.slice(0, 300) };
      if (targetMsg) {
        const extra = { ...(targetMsg.extra || {}), scenes: [...(targetMsg.extra?.scenes || []), sceneEntry] };
        await patchRpMessage(targetMsg.id, { extra });
      } else {
        await insertRpMessage({ role: "system", speaker_name: "Scene", is_system: true, content: "*Scene illustration:* " + prompt.slice(0, 140), extra: { scenes: [sceneEntry] } });
      }
      renderMessages();
      L.followIfAtBottom(true);
      toast("Scene image ready");
    } catch (e) {
      toast("Scene image error: " + (e.message || e), true);
    }
  }

  // ---------- v2.8.0: follow-up replies in the direct browser path ----------
  function followUpCandidatesDirect(grp, c, nat, presentIds) {
    const states = getStoryState(c).presence_states || {};
    const present = new Set(presentIds);
    return (grp.members || [])
      .filter((m) => !m.muted && byId(S.characters, m.character_id) && (!nat.scenePresence || present.has(m.character_id)))
      .filter((m) => (states[m.character_id] || "present") === "present")
      .map((m) => { const ch = byId(S.characters, m.character_id); return { id: ch.id, name: ch.name, talkativeness: Number(m.talkativeness ?? ch.talkativeness ?? 0.5) }; });
  }
  function followUpCountsSinceUser(messages) {
    const counts = {}; let chain = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.hidden) continue;
      if (m.role === "user") break;
      if (m.role === "assistant" && m.speaker_id) { counts[m.speaker_id] = (counts[m.speaker_id] || 0) + 1; chain++; }
    }
    return { counts, chain };
  }
  async function runFollowUpsDirect({ c, grp, nat, model, sampler, persona, userName, presentIds }) {
    const { counts, chain } = followUpCountsSinceUser(S.messages);
    let chainCount = chain;
    let resetNext = false;
    let round = 0;
    const log = [];
    const strategy = grp.activation_strategy || "natural_smart";
    const useSmart = strategy === "natural_smart" || (strategy === "natural" && nat.smartSpeaker);
    const save = async (info) => {
      S.lastFollowUp = info;
      log.push({ roundIndex: info.roundIndex, speakerName: info.speakerName, continue: info.continue, momentum: info.momentum, reason: info.reason });
      try { await saveNaturalState(c.id, { last_followup: { ...info, log: log.slice(-12) } }); } catch {}
    };
    while (!S.stopFlag) {
      if (S.followUpInterrupt && nat.followUpQueueInterrupts) {
        await save({ continue: false, reason: "Your queued message goes next", interrupted: true, round: [], at: new Date().toISOString() });
        break;
      }
      round++;
      let curPresent = presentIds.slice();
      const candidates = followUpCandidatesDirect(grp, c, nat, curPresent);
      const lastMsg = [...S.messages].reverse().find((m) => !m.hidden) || null;
      const lastSpeakerId = lastMsg?.role === "assistant" ? lastMsg.speaker_id : null;
      let judgment = null;
      if (useSmart && candidates.length) {
        if (nat.typingAndPacing) showTyping({ label: "Seeing who responds…" });
        const fp = RP().buildFollowUpPrompt({ candidates, messages: S.messages, persona, lastSpeakerName: byId(S.characters, lastSpeakerId)?.name || "", counts, round });
        try {
          const raw = await callSimpleLm(bgModelFor(c, model), fp.messages, { maxTokens: 100, temperature: 0.3, noThink: true });
          judgment = RP().parseFollowUpJudgment(raw, candidates);
        } catch { judgment = null; }
        if (S.stopFlag) break;
      }
      const dec = RP().decideFollowUp({ group: grp, candidates, messages: S.messages, settings: nat, counts, chainCount, judgment, lastSpeakerId, resetDecay: resetNext });
      resetNext = false;
      if (dec.resetDecay) for (const k of Object.keys(counts)) delete counts[k];
      await save({ ...dec, judgment: judgment?.ok ? { momentum: judgment.momentum, signal: judgment.signal, reason: judgment.reason, next: judgment.nextName, continue: judgment.continue } : null, roundIndex: round, chainCount, cap: nat.followUpMaxChain, at: new Date().toISOString() });
      if (!dec.continue) { hideTyping(); break; }
      const sp = byId(S.characters, dec.speakerId);
      if (!sp) break;
      if (nat.typingAndPacing) {
        const delayMs = RP().computePacingDelay(lastMsg ? RP().activeSwipeText(lastMsg) : "", nat, { isGroup: true });
        S.speakingCharId = sp.id; renderBar();
        showTyping({ speakerId: sp.id, speakerName: sp.name, avatar: sp.avatar || "" });
        if (delayMs > 0) await sleepPacing(delayMs);
        if (S.stopFlag) break;
      }
      S.speakingCharId = sp.id; renderBar();
      if (nat.typingAndPacing) showTyping({ speakerId: sp.id, speakerName: sp.name, avatar: sp.avatar || "" });
      let { built, groupMembers } = buildPromptForSpeaker(sp, { mode: "normal" });
      const otherNames = groupMembers.filter((m) => m.id !== sp.id).map((m) => m.name);
      const mergedSampler = { ...sampler, stop: [...(Array.isArray(sampler.stop) ? sampler.stop : []), ...(built.naturalMeta?.stopStrings || [])].slice(0, 8) };
      const cleanerOpts = nat.cleanerReplies
        ? { enabled: true, speakerName: sp.name, userName, otherNames, stopAtOtherSpeakers: nat.stopAtOtherSpeakers !== false, stripLeadingName: nat.stripLeadingName !== false }
        : { enabled: false };
      const streamRow = createStreamingRow(sp.name, sp.avatar || "", false);
      if (S.active) $("#messages").appendChild(streamRow);
      S.streamMsgEl = streamRow;
      renderTyping();
      L.followIfAtBottom(true);
      let rawOut = await streamDirectLm(model, built.messages, mergedSampler, streamRow, cleanerOpts);
      if (S.stopFlag) break;
      if (nat.cleanerReplies && nat.dedupPhrases && rawOut) {
        const recentAsst = S.messages.filter((m) => m.role === "assistant" && !m.hidden).slice(-6).map((m) => RP().activeSwipeText(m));
        const rep = RP().detectRepeatedPhrases(rawOut, recentAsst);
        if (rep.hasRepetition && rep.phrases.length) {
          ({ built } = buildPromptForSpeaker(sp, { mode: "normal", antiRepeatPhrases: rep.phrases }));
          paintStreamRow(streamRow, "Rephrasing…", "");
          const retryOut = await streamDirectLm(model, built.messages, mergedSampler, streamRow, cleanerOpts);
          if (retryOut && retryOut.trim()) rawOut = retryOut;
        }
      }
      if (S.stopFlag) break;
      const membersNow = (grp.members || []).map((m) => byId(S.characters, m.character_id)).filter(Boolean);
      const repaired = await repairDirectReply({ rawOut, messages: built.messages, sampler: mergedSampler, streamRow, cleanerOpts, speaker: sp, members: membersNow, nat, model });
      let finalText = repaired.text, thought = repaired.thought;
      let saveSp = repaired.speaker || sp;
      if (S.streamMsgEl) { S.streamMsgEl.remove(); S.streamMsgEl = null; }
      if (repaired.empty) {
        showEmptyReplyNotice(sp);
        break;
      }
      if (S.streamMsgEl) { S.streamMsgEl.remove(); S.streamMsgEl = null; }
      if (!finalText.trim()) break;
      const extra = { model, follow_up: { round, momentum: dec.momentum, reason: dec.reason } };
      if (nat.scenePresence) extra.witnesses = curPresent.slice();
      if (thought) extra.thoughts = [thought];
      await insertRpMessage({ role: "assistant", speaker_id: saveSp.id, speaker_name: saveSp.name, content: finalText, extra });
      renderMessages(); renderTyping(); L.followIfAtBottom(true);
      counts[sp.id] = (counts[sp.id] || 0) + 1;
      chainCount++;
    }
  }

  // ---------- v2.8.0: queued user messages ----------
  // Stop keeps queued text: it stays visible in the queue pill (Edit puts it back in the composer).
  function queueBusy() { return S.generating || S.drainingQueue; }
  function renderQueuePill() {
    let pill = $("#rp-queue-pill");
    const show = S.active && !isLocked() && S.queue.length > 0;
    if (!show) { if (pill) pill.remove(); return; }
    if (!pill) {
      pill = document.createElement("div");
      pill.id = "rp-queue-pill";
      pill.className = "rp-queue-pill";
      pill.setAttribute("role", "status");
      const wrap = $(".composer-wrap");
      wrap.insertBefore(pill, $("#composer"));
    }
    const first = S.queue[0];
    const who = S.speakingCharId ? (byId(S.characters, S.speakingCharId)?.name || "this reply") : "this reply";
    const more = S.queue.length > 1 ? " (+" + (S.queue.length - 1) + " more)" : "";
    pill.innerHTML = '<span class="rp-queue-text">Queued — will send after ' + esc(who) + ' finishes' + more + ': <em>' + esc(first.text.length > 80 ? first.text.slice(0, 80) + "…" : first.text) + '</em>' + (S.queue.length > 1 ? S.queue.slice(1).map((q, i) => '<br><span class="rp-queue-more">' + (i + 2) + '. <em>' + esc(q.text.length > 80 ? q.text.slice(0, 80) + "…" : q.text) + '</em></span>').join("") : "") + '</span>' +
      '<button type="button" class="rp-queue-btn" data-q="edit" title="Edit queued message">Edit</button>' +
      '<button type="button" class="rp-queue-btn" data-q="cancel" title="Cancel queued message" aria-label="Cancel queued message">✕</button>';
    pill.querySelector('[data-q="edit"]').addEventListener("click", () => {
      const item = S.queue.shift();
      const inp = $("#input");
      inp.value = item.text + (inp.value.trim() ? "\n" + inp.value : "");
      autosize(); updateSend(); renderQueuePill(); inp.focus();
    });
    pill.querySelector('[data-q="cancel"]').addEventListener("click", () => { S.queue.shift(); renderQueuePill(); updateSend(); });
  }
  function queueUserMessage(text) {
    S.queue = RP().enqueueUserMessage(S.queue, text);
    const nat = getNaturalSettings();
    if (nat.followUpQueueInterrupts) {
      S.followUpInterrupt = true;
      if (S.activeRunId) rigApi("/api/runs/" + encodeURIComponent(S.activeRunId) + "/followup-stop", { method: "POST" }).catch(() => {});
    }
    renderQueuePill();
    updateSend();
  }
  async function drainQueue() {
    if (S.drainingQueue || S.stopFlag || !S.queue.length) return;
    S.drainingQueue = true;
    try {
      while (S.queue.length && !S.stopFlag && S.active) {
        const { next, queue } = RP().takeNextQueuedMessage(S.queue);
        S.queue = queue;
        S.followUpInterrupt = false;
        renderQueuePill();
        if (!next) break;
        await submit(next.text, { fromQueue: true });
      }
    } finally {
      S.drainingQueue = false;
      S.followUpInterrupt = false;
      renderQueuePill();
      updateSend();
    }
  }

  // ---------- v2.8.0: slash-command autocomplete ----------
  const AC = { open: false, items: [], index: 0, info: null, el: null };
  function acChars() {
    const c = currentChat();
    return getChatCharacters(c, currentGroup()).map((ch) => ({ id: ch.id, name: ch.name }));
  }
  function closeAutocomplete() {
    AC.open = false; AC.items = []; AC.info = null;
    if (AC.el) AC.el.remove();
    AC.el = null;
    $(".composer-wrap")?.classList.remove("rp-ac-open");
  }
  function updateAutocomplete() {
    const inp = $("#input");
    if (!S.active || isLocked() || !inp || state.mode !== "roleplay") return closeAutocomplete();
    const info = RP().slashAutocomplete(inp.value, { characters: acChars() });
    if (!info || !info.open) return closeAutocomplete();
    AC.info = info;
    AC.items = info.items || [];
    if (AC.index >= AC.items.length) AC.index = 0;
    if (!AC.el) {
      AC.el = document.createElement("div");
      AC.el.id = "rp-cmd-ac";
      AC.el.className = "rp-cmd-ac";
      AC.el.setAttribute("role", "listbox");
      $(".composer-wrap").appendChild(AC.el);
    }
    $(".composer-wrap")?.classList.add("rp-ac-open");
    const head = info.mode === "args"
      ? '<div class="rp-cmd-ac-head"><code>' + esc(info.syntax) + '</code><span>' + esc(info.hint || info.desc || "") + '</span></div>'
      : '<div class="rp-cmd-ac-head"><span>Commands — tap one to use it</span></div>';
    AC.el.innerHTML = head + AC.items.map((it, i) =>
      '<div class="rp-cmd-ac-row' + (i === AC.index ? " on" : "") + '" role="option" data-i="' + i + '" aria-selected="' + (i === AC.index) + '">' +
      (it.kind === "command"
        ? '<code class="rp-cmd-ac-syn">' + esc(it.syntax) + '</code><span class="rp-cmd-ac-desc">' + esc(it.desc) + '</span>'
        : '<code class="rp-cmd-ac-syn">' + esc(it.label) + '</code><span class="rp-cmd-ac-desc">' + esc(it.desc) + '</span>') +
      '</div>').join("");
    AC.el.querySelectorAll(".rp-cmd-ac-row").forEach((row) => {
      const pick = (e) => { e.preventDefault(); if (Date.now() - (AC.lastPick || 0) < 120) return; AC.lastPick = Date.now(); acceptAutocomplete(Number(row.dataset.i)); };
        row.addEventListener("pointerdown", pick);
        // Some touch browsers deliver taps without pointerdown; accept on touchend/click too (accept is idempotent per open popup).
        row.addEventListener("touchend", (e) => { if (AC.open && row.isConnected) pick(e); });
        row.addEventListener("click", (e) => { if (AC.open && row.isConnected) pick(e); });
    });
    AC.open = true;
    positionAutocomplete();
  }
  function positionAutocomplete() {
    if (!AC.el) return;
    const wrap = $(".composer-wrap");
    const comp = $("#composer");
    AC.el.style.bottom = (wrap.getBoundingClientRect().bottom - comp.getBoundingClientRect().top + 6) + "px";
  }
  function acceptAutocomplete(i = AC.index) {
    const it = AC.items[i];
    const inp = $("#input");
    if (!it) {
      // No list rows (free-text argument): just close.
      closeAutocomplete();
      return false;
    }
    inp.value = it.insert;
    autosize();
    AC.index = 0;
    updateAutocomplete();
    // After accepting a command with no arguments, close.
    if (it.kind === "command" && !it.insert.endsWith(" ")) closeAutocomplete();
    inp.focus();
    try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch {}
    updateSend();
    return true;
  }
  function autocompleteKey(e) {
    if (!AC.open || state.mode !== "roleplay") return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!AC.items.length) return false;
      e.preventDefault();
      AC.index = (AC.index + (e.key === "ArrowDown" ? 1 : -1) + AC.items.length) % AC.items.length;
      updateAutocomplete();
      AC.el?.querySelector(".rp-cmd-ac-row.on")?.scrollIntoView({ block: "nearest" });
      return true;
    }
    if (e.key === "Escape") { e.preventDefault(); closeAutocomplete(); return true; }
    if (e.key === "Tab" && AC.items.length) { e.preventDefault(); acceptAutocomplete(); return true; }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && AC.items.length) {
      // Touch devices keep Enter as newline unless a hardware keyboard is used; accept only on non-touch.
      if (isTouchLike()) return false;
      e.preventDefault();
      acceptAutocomplete();
      return true;
    }
    return false;
  }
  function isTouchLike() {
    try { if (navigator.userAgentData?.mobile) return true; } catch {}
    const ua = navigator.userAgent || "";
    return /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) || matchMedia("(pointer: coarse)").matches;
  }
  function installAutocomplete() {
    const inp = $("#input");
    if (!inp || inp.dataset.rpAc) return;
    inp.dataset.rpAc = "1";
    inp.addEventListener("input", () => { AC.index = 0; updateAutocomplete(); });
    inp.addEventListener("keydown", (e) => { if (autocompleteKey(e)) e.stopImmediatePropagation(); }, true);
    inp.addEventListener("blur", () => { setTimeout(() => { if (document.activeElement !== inp) closeAutocomplete(); }, 150); });
  }

  // ---------- v2.8.0: per-chat serialized jobs (direct path mirrors the helper scheduler) ----------
  function renderQueueIndicator() {
    let el = $("#rp-queue-indicator");
    const parts = [];
    if (S.queue.length) parts.push("your message");
    const hq = S.helperQueue;
    if (hq && Array.isArray(hq.next)) for (const n of hq.next) if (n !== "current reply") parts.push(n === "story update" ? "story update" : n);
    if (S.bgPending && !(hq && hq.storyUpdatePending)) parts.push("story update");
    const show = S.active && !isLocked() && (parts.length > 0 || (hq && hq.busy === "story update")) && (S.generating || S.bgPending || (hq && hq.storyUpdatePending));
    if (!show) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement("div");
      el.id = "rp-queue-indicator";
      el.className = "rp-queue-indicator";
      const box = $("#messages");
      if (!box) return;
      box.appendChild(el);
    } else if (el.parentElement && el.nextSibling) el.parentElement.appendChild(el);
    if (hq && hq.busy === "story update") el.textContent = "Updating story…" + (parts.length ? " then " + parts.join(" · then ") : "");
    else el.textContent = "Next: " + parts.join(" · then ");
  }
  async function refreshStoryStateFromDb(chatId) {
    try {
      const { data } = await sb.from("rp_chats").select("story_state").eq("id", chatId).maybeSingle();
      const c = byId(S.chats, chatId);
      if (c && data && data.story_state) { const lv = c.story_state?.settings?.viewMode; c.story_state = data.story_state; if (lv && c.story_state.settings) c.story_state = { ...c.story_state, settings: { ...c.story_state.settings, viewMode: lv } }; if (S.active && S.currentChatId === chatId) renderBar(); }
    } catch {}
  }
  function scheduleStoryRefresh(chatId) {
    // The helper runs the story update shortly after the reply run ends; refresh the chat's story state afterwards.
    for (const ms of [2500, 8000, 20000]) setTimeout(() => { if (!S.generating) { refreshStoryStateFromDb(chatId); loadChatMemories(chatId).catch(() => {}); } }, ms);
  }

  // ---------- Submit & Slash Commands ----------
  async function submit(rawText, { fromQueue = false } = {}) {
    if (!fromQueue && queueBusy() && String(rawText || "").trim()) { queueUserMessage(rawText); return; }
    const c = currentChat();
    if (!c) { toast("Pick or create a character first.", true); return; }
    const text = String(rawText || "").trim();
    if (!text) return runGeneration({});
    const slash = RP().parseSlashCommand(text);
    if (slash && !slash.unknown) {
      if (slash.cmd === "sys" || slash.cmd === "narrate") {
        if (!slash.arg) return;
        await insertRpMessage({ role: "system", speaker_name: slash.cmd === "narrate" ? "Narrator" : "System", is_system: true, content: slash.arg });
        renderMessages(); L.jumpToBottom(); return;
      }
      if (slash.cmd === "roll") {
        const r = RP().rollDice(slash.arg || "1d20");
        if (!r) { toast("Usage: /roll 2d6+3", true); return; }
        await insertRpMessage({ role: "system", speaker_name: "Dice", is_system: true, content: "🎲 Rolled **" + (slash.arg || "1d20") + "**: [" + r.rolls.join(", ") + "]" + (r.mod ? (r.mod > 0 ? " + " + r.mod : " - " + Math.abs(r.mod)) : "") + " = **" + r.total + "**" });
        renderMessages(); L.jumpToBottom(); return;
      }
      if (slash.cmd === "continue") {
        const last = [...S.messages].reverse().find((m) => m.role === "assistant" && !m.hidden);
        if (!last) { toast("No character message to continue.", true); return; }
        const sp = byId(S.characters, last.speaker_id) || currentChar();
        return runGeneration({ speakerChar: sp, mode: "continue", continueMsg: last });
      }
      if (slash.cmd === "impersonate") {
        return runGeneration({ mode: "impersonate", impersonateHint: slash.arg });
      }
      if (slash.cmd === "gen") {
        return generateSceneImage(slash.arg);
      }
      if (slash.cmd === "enter" || slash.cmd === "leave") {
        const grp = currentGroup();
        if (!grp) { toast("/" + slash.cmd + " is for group chats.", true); return; }
        const members = (grp.members || []).map((m) => byId(S.characters, m.character_id)).filter(Boolean);
        if (!slash.target) { toast("Usage: /" + slash.cmd + " <character name>", true); return; }
        if (slash.target.toLowerCase() === "all") {
          await setMemberPresence("__all__", slash.cmd);
          await insertRpMessage({ role: "system", is_system: true, speaker_name: "Scene", content: slash.cmd === "enter" ? "*Everyone enters the scene.*" : "*Everyone leaves the scene.*" });
          renderMessages(); L.jumpToBottom();
          toast(slash.cmd === "enter" ? "All members are now present." : "All members marked absent.");
          return;
        }
        const target = RP().matchCharacterByName(slash.target, members);
        if (!target) { toast("Character not found in group: " + slash.target, true); return; }
        await setMemberPresence(target.id, slash.cmd);
        await insertRpMessage({
          role: "system", is_system: true, speaker_name: "Scene",
          content: slash.cmd === "enter" ? ("*" + target.name + " enters the scene.*") : ("*" + target.name + " leaves the scene.*"),
        });
        renderMessages(); L.jumpToBottom();
        toast(target.name + (slash.cmd === "enter" ? " is now present." : " left the scene."));
        return;
      }
      if (slash.cmd === "skip") { await performTimeSkip(slash.arg || "1 hour"); return; }
      if (slash.cmd === "time") {
        if (!slash.arg) { toast("Usage: /time <time of day>", true); return; }
        await saveStoryState(c.id, (st) => ({ ...st, scene: { ...st.scene, time: slash.arg } }));
        renderBar(); toast("Time set to " + slash.arg); return;
      }
      if (slash.cmd === "location") {
        if (!slash.arg) { toast("Usage: /location <place>", true); return; }
        await saveStoryState(c.id, (st) => ({ ...st, scene: { ...st.scene, location: slash.arg } }));
        renderBar(); toast("Location set to " + slash.arg); return;
      }
      if (slash.cmd === "weather") {
        await saveStoryState(c.id, (st) => ({ ...st, scene: { ...st.scene, weather: slash.arg } }));
        renderBar(); toast("Weather updated."); return;
      }
      if (slash.cmd === "scene") {
        const parts = (slash.arg || "").split("|").map((x) => x.trim());
        await saveStoryState(c.id, (st) => ({
          ...st,
          scene: { ...st.scene, location: parts[0] || st.scene.location, time: parts[1] || st.scene.time, weather: parts[2] || st.scene.weather },
        }));
        await insertRpMessage({
          role: "system", is_system: true, speaker_name: "New Scene",
          content: "🎬 **New Scene:** " + (slash.arg || "Scene transition"),
          extra: { scene_break: true },
        });
        renderBar(); renderMessages(); L.followIfAtBottom(true); return;
      }
      if (slash.cmd === "event") { await triggerWorldEvent(slash.arg || ""); return; }
      if (slash.cmd === "state") {
        const chars = getChatCharacters(c, currentGroup());
        const target = RP().matchCharacterByName(slash.target, chars);
        if (!target) { toast("Character not found: " + slash.target, true); return; }
        const valid = RP().PERCEPTION_STATES.includes(slash.state) ? slash.state : "present";
        await setCharacterPerception(target.id, valid);
        await insertRpMessage({ role: "system", is_system: true, speaker_name: "Scene", content: "*" + target.name + " is now " + valid + ".*" });
        renderMessages(); toast(target.name + " marked " + valid); return;
      }
      if (slash.cmd === "whisper") {
        const chars = getChatCharacters(c, currentGroup());
        const target = RP().matchCharacterByName(slash.target, chars);
        if (!target) { toast("Whisper target not found: " + slash.target, true); return; }
        if (!slash.text) { toast("Usage: /whisper <character> <message>", true); return; }
        const wRow = await insertRpMessage({
          role: "user", speaker_name: activePersona().name, content: slash.text,
          extra: { whisper_to: target.id, whisper_to_name: target.name, witnesses: [target.id] },
        });
        if (wRow && currentGroup() && getNaturalSettings(c, currentGroup()).separateChats && uid()) {
          await seedPrivateChatsForCurrentChat(c, currentGroup());
          const existingByChar = new Map([...S.privateChats.entries()].map(([cid, v]) => [cid, v.entries]));
          const prop = RP().propagateMainMessageToPrivateChats(wRow, chars, { userName: activePersona().name, charsById: new Map(S.characters.map((x) => [x.id, x])), presenceStates: getStoryState(c).presence_states || {}, existingByChar });
          if (prop.entries.length) {
            const nowIso = new Date().toISOString();
            const rows = prop.entries.map((pe) => ({ user_id: uid(), chat_id: c.id, character_id: pe.character_id, seq: pe.seq, kind: pe.kind, main_msg_id: pe.main_msg_id, speaker_name: pe.speaker_name, content: pe.content, thought: "", drafts: [], recalled_memories: [], extra: pe.extra || {}, created_at: nowIso }));
            for (const rItem of rows) { const sl = S.privateChats.get(rItem.character_id); if (sl) sl.entries.push(rItem); }
            try { await sb.from("rp_private_messages").insert(rows); } catch {}
            renderBar();
          }
        }
        renderMessages(); L.followIfAtBottom(true);
        await runGeneration({ speakerChar: target, whisperToId: target.id });
        return;
      }
      if (slash.cmd === "as") {
        const target = S.characters.find((x) => x.name.toLowerCase() === slash.target.toLowerCase() || x.name.toLowerCase().startsWith(slash.target.toLowerCase()));
        if (!target) { toast("Character not found: " + slash.target, true); return; }
        if (slash.text) {
          await insertRpMessage({ role: "user", speaker_name: activePersona().name, content: slash.text });
          renderMessages(); L.jumpToBottom();
        }
        return runGeneration({ speakerChar: target });
      }
      if (slash.cmd === "memory") {
        const notes = Array.isArray(c.memory_notes) ? c.memory_notes.slice() : [];
        const sub = slash.arg || "";
        if (!sub || sub === "list") { openStoryModal("memory"); return; }
        if (sub === "clear") { await patchChat(c.id, { memory_notes: [] }); toast("Chat memory notes cleared."); return; }
        const textNote = sub.replace(/^add\s+/i, "").trim();
        if (textNote) { notes.push({ id: crypto.randomUUID(), text: textNote }); await patchChat(c.id, { memory_notes: notes }); toast("Added memory note."); }
        return;
      }
    }
    const persona = activePersona();
    await insertRpMessage({ role: "user", speaker_name: persona?.name || "User", content: text });
    renderMessages();
    L.jumpToBottom();
    await runGeneration({});
  }

  // ---------- Rendering: Sidebar, Top Bar, Messages ----------
  function renderAll() {
    if (!S.active) return;
    ensureDom();
    renderSidebar();
    renderBar();
    renderMessages();
  }

  function renderSidebar() {
    const list = $("#rp-side-list"); if (!list) return;
    const q = S.search.trim().toLowerCase();
    list.innerHTML = "";
    if (S.sideTab === "characters") {
      const items = S.characters.filter((ch) => !q || ch.name.toLowerCase().includes(q) || (ch.tags || []).some((t) => t.toLowerCase().includes(q)));
      if (!items.length) { list.innerHTML = '<div class="muted small" style="padding:12px">No characters yet. Click ＋ to create or ⤒ to import a V2/V3 card.</div>'; return; }
      for (const ch of items) {
        const row = document.createElement("div");
        row.className = "rp-item" + (ch.id === S.currentCharId ? " active" : "");
        row.dataset.id = ch.id;
        row.innerHTML = '<div class="rp-item-av">' + avHtml(ch.avatar, ch.name, ch.sealed) + '</div>' +
          '<div class="rp-item-body"><div class="rp-item-name">' + esc(ch.name) + '</div><div class="rp-item-sub">' + esc((ch.tags || []).slice(0, 3).join(", ") || (ch.description || "").slice(0, 40)) + '</div></div>' +
          '<div class="rp-item-acts"><button type="button" class="rp-mini-btn' + (ch.favorite ? " fav" : "") + '" data-act="fav" title="Favorite">★</button><button type="button" class="rp-mini-btn" data-act="edit" title="Edit">✎</button><button type="button" class="rp-mini-btn" data-act="del" title="Delete">🗑</button></div>';
        row.addEventListener("click", async (e) => {
          const act = e.target.closest("button")?.dataset.act;
          if (act === "fav") { ch.favorite = !ch.favorite; await sb.from("rp_characters").update({ favorite: ch.favorite }).eq("id", ch.id); renderSidebar(); return; }
          if (act === "edit") { openCharacterModal(ch); return; }
          if (act === "del") { if (await lmwAsk("Delete character \"" + ch.name + "\"?")) { await sb.from("rp_characters").delete().eq("id", ch.id); S.characters = S.characters.filter((x) => x.id !== ch.id); renderSidebar(); } return; }
          const existing = S.chats.find((x) => x.character_id === ch.id && !x.group_id);
          if (existing) { await openChat(existing.id); closeSidebar(); } else { await startChatWithCharacter(ch.id); }
        });
        list.appendChild(row);
      }
      return;
    }
    if (S.sideTab === "groups") {
      const items = S.groups.filter((g) => !q || g.name.toLowerCase().includes(q));
      if (!items.length) { list.innerHTML = '<div class="muted small" style="padding:12px">No groups yet. Click ＋ to build a multi-character party.</div>'; return; }
      for (const g of items) {
        const row = document.createElement("div");
        row.className = "rp-item" + (g.id === S.currentGroupId ? " active" : "");
        const count = (g.members || []).length;
        row.innerHTML = '<div class="rp-item-av">👥</div>' +
          '<div class="rp-item-body"><div class="rp-item-name">' + esc(g.name) + '</div><div class="rp-item-sub">' + count + ' members · ' + esc(g.activation_strategy) + '</div></div>' +
          '<div class="rp-item-acts"><button type="button" class="rp-mini-btn" data-act="edit" title="Edit group">✎</button><button type="button" class="rp-mini-btn" data-act="del" title="Delete">🗑</button></div>';
        row.addEventListener("click", async (e) => {
          const act = e.target.closest("button")?.dataset.act;
          if (act === "edit") { openGroupModal(g); return; }
          if (act === "del") { if (await lmwAsk("Delete group \"" + g.name + "\"?")) { await sb.from("rp_groups").delete().eq("id", g.id); S.groups = S.groups.filter((x) => x.id !== g.id); renderSidebar(); } return; }
          const existing = S.chats.find((x) => x.group_id === g.id);
          if (existing) { await openChat(existing.id); closeSidebar(); } else { await startChatWithGroup(g.id); }
        });
        list.appendChild(row);
      }
      return;
    }
    const items = S.chats.filter((c) => !q || (c.title || "").toLowerCase().includes(q));
    if (!items.length) { list.innerHTML = '<div class="muted small" style="padding:12px">No stories yet. Pick a character or group to begin!</div>'; return; }
    for (const c of items) {
      const ch = c.character_id ? byId(S.characters, c.character_id) : null;
      const grp = c.group_id ? byId(S.groups, c.group_id) : null;
      const row = document.createElement("div");
      row.className = "rp-item" + (c.id === S.currentChatId ? " active" : "");
      row.innerHTML = '<div class="rp-item-av">' + (grp ? "👥" : avHtml(ch?.avatar, ch?.name || c.title, c.sealed)) + '</div>' +
        '<div class="rp-item-body"><div class="rp-item-name">' + (c.parent_chat_id ? "🔀 " : "") + esc(c.title || "Untitled") + '</div><div class="rp-item-sub">' + esc(grp ? grp.name : (ch?.name || "Story")) + '</div></div>' +
        '<div class="rp-item-acts"><button type="button" class="rp-mini-btn" data-act="exp" title="Export JSONL">⤓</button><button type="button" class="rp-mini-btn" data-act="del" title="Delete">🗑</button></div>';
      row.addEventListener("click", async (e) => {
        const act = e.target.closest("button")?.dataset.act;
        if (act === "exp") { await exportCurrentOrChatJsonl(c); return; }
        if (act === "del") {
          if (await lmwAsk("Delete story \"" + c.title + "\"?")) {
            await sb.from("rp_chats").delete().eq("id", c.id);
            S.chats = S.chats.filter((x) => x.id !== c.id);
            if (S.currentChatId === c.id) { S.currentChatId = S.chats[0]?.id || null; await openChat(S.currentChatId); }
            else renderSidebar();
          }
          return;
        }
        await openChat(c.id); closeSidebar();
      });
      list.appendChild(row);
    }
  }

  // Mobile (v2.7.1): the secondary Roleplay tools live behind one ⋯ button that opens a bottom sheet.
  // Each sheet item forwards to the original toolbar button, so every control stays reachable.
  function closeToolsSheet() {
    $("#rp-tools-sheet")?.remove();
    $("#rp-btn-more")?.setAttribute("aria-expanded", "false");
  }
  function openToolsSheet() {
    if ($("#rp-tools-sheet")) { closeToolsSheet(); return; }
    if (isLocked()) return;
    const bar = $("#rp-bar"); if (!bar) return;
    const src = [...bar.querySelectorAll(".rp-bar-tools .rp-pill, #rp-btn-grp-edit")];
    const wrap = document.createElement("div");
    wrap.id = "rp-tools-sheet";
    wrap.className = "rp-tools-sheet";
    wrap.innerHTML = '<div class="rp-sheet-scrim" data-close="1"></div>' +
      '<div class="rp-sheet" role="dialog" aria-modal="true" aria-label="Story tools">' +
      '<div class="rp-sheet-grip" aria-hidden="true"></div>' +
      '<div class="rp-sheet-head"><h2>Story tools</h2><button type="button" class="icon-btn" data-close="1" aria-label="Close">✕</button></div>' +
      '<div class="rp-sheet-grid">' + src.map((b) => '<button type="button" class="rp-sheet-item" data-for="' + esc(b.id) + '">' + esc(b.textContent.trim()) + '</button>').join("") + '</div>' +
      '</div>';
    wrap.addEventListener("click", (e) => {
      if (e.target.closest("[data-close]")) { closeToolsSheet(); return; }
      const it = e.target.closest(".rp-sheet-item"); if (!it) return;
      closeToolsSheet();
      document.getElementById(it.dataset.for)?.click();
    });
    document.body.appendChild(wrap);
    $("#rp-btn-more")?.setAttribute("aria-expanded", "true");
  }
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeToolsSheet(); });

  function renderBar() {
    const bar = $("#rp-bar"); if (!bar) return;
    const c = currentChat(); const ch = currentChar(); const grp = currentGroup(); const pers = activePersona();
    const title = grp ? ("👥 " + grp.name) : (ch ? ch.name : "Roleplay");
    const wiCount = S.lastPrompt?.lorebookResult?.activated?.length || 0;
    const html = [
      '<div class="rp-bar-row">',
      '  <div class="rp-bar-title"><span>' + esc(title) + '</span></div>',
      '  <div class="rp-bar-tools">',
      '    <button type="button" class="rp-pill" id="rp-btn-persona" title="Switch or edit persona">🧑 ' + esc(pers?.name || "User") + '</button>',
      '    <button type="button" class="rp-pill" id="rp-btn-lore" title="World Info / Lorebooks">🌍 Lorebooks</button>',
      '    <button type="button" class="rp-pill" id="rp-btn-story" title="Author\'s Note, Summary & Memory">📝 Story</button>',
      '    <button type="button" class="rp-pill" id="rp-btn-storymode" title="Story Mode Settings, Prose Rules & Needs">📜 Story Mode</button>',
      '    <button type="button" class="rp-pill" id="rp-btn-minds" title="Character Minds: Needs, Goals, Memories & Beliefs">🧠 Minds</button>',
      '    <button type="button" class="rp-pill" id="rp-btn-state" title="Story State: Inventory, Conditions, Facts & NPCs">📦 State</button>',
      '    <button type="button" class="rp-pill" id="rp-btn-natural" title="Natural Conversation Settings & Relationships">✨ Natural</button>',
      '    <button type="button" class="rp-pill" id="rp-btn-prompt" title="Templates & Sampler Presets">⚙ Prompt</button>',
      '    <button type="button" class="rp-pill" id="rp-btn-inspect" title="Prompt & Lorebook Inspector">🔍 Inspect' + (wiCount ? " (" + wiCount + ")" : "") + '</button>',
      '    <button type="button" class="rp-pill" id="rp-btn-scene" title="Generate scene image with ComfyUI">🎨 Scene</button>',
      '  </div>',
      '  <button type="button" class="rp-more-btn" id="rp-btn-more" aria-label="Story tools" aria-haspopup="dialog" aria-expanded="false" title="Story tools">⋯</button>',
      '</div>',
    ];
    if (grp) {
      const nat = getNaturalSettings(c, grp);
      const presentSet = nat.scenePresence ? getPresentIds(grp, c) : null;
      const chips = (grp.members || []).map((m) => {
        const mc = byId(S.characters, m.character_id); if (!mc) return "";
        const isPresent = !presentSet || presentSet.has(mc.id);
        const cls = "rp-member-chip" + (m.muted ? " muted" : "") + (!isPresent ? " absent" : "") + (S.speakingCharId === mc.id ? " speaking" : "");
        const presBtn = nat.scenePresence && !m.muted
          ? '<span class="rp-pres-dot' + (isPresent ? " in" : " out") + '" data-pres="' + esc(mc.id) + '" title="' + (isPresent ? "Present in scene (tap to mark absent)" : "Absent from scene (tap to bring back)") + '" role="button" tabindex="0">' + (isPresent ? "●" : "○") + '</span>'
          : "";
        return '<button type="button" class="' + cls + '" data-speak="' + esc(mc.id) + '" data-present="' + (isPresent ? "1" : "0") + '" title="' + (isPresent ? ("Tap to let " + esc(mc.name) + " speak next") : (esc(mc.name) + " is absent from the scene")) + '"><span class="rp-chip-av">' + avHtml(mc.avatar, mc.name, mc.sealed) + '</span><span class="rp-chip-name">' + esc(mc.name) + '</span>' + presBtn + '</button>';
      }).join("");
      html.push([
        '<div class="rp-bar-row">',
        '  <div class="rp-members">' + chips + '</div>',
        '  <button type="button" class="rp-pill' + (S.autoRunning ? " active" : "") + '" id="rp-btn-auto">' + (S.autoRunning ? "⏹ Stop Auto" : "▶ Auto") + '</button>',
        '  <button type="button" class="rp-pill" id="rp-btn-grp-edit" title="Group settings">⚙ Group</button>',
        '</div>',
      ].join(""));
      if (!isLocked() && nat.separateChats && getViewMode(c) === "author") {
        const privTabs = (grp.members || []).map((m) => {
          const mc = byId(S.characters, m.character_id); if (!mc) return "";
          const cnt = S.privateChats.get(mc.id)?.entries?.length || 0;
          return '<button type="button" class="rp-priv-tab" role="tab" data-priv-char="' + esc(mc.id) + '" title="Read ' + esc(mc.name) + '\'s private chat (Author view)"><span class="rp-chip-av">' + avHtml(mc.avatar, mc.name, mc.sealed) + '</span><span>' + esc(mc.name) + '</span>' + (cnt ? '<span class="rp-priv-cnt">' + cnt + '</span>' : "") + '</button>';
        }).join("");
        html.push('<div class="rp-private-tabs" id="rp-private-tabs" role="tablist" aria-label="Character private chats"><span class="rp-priv-label">🔒 Private chats</span>' + privTabs + '</div>');
      }
    }
    if (c && !isLocked()) {
      const st = getStoryState(c);
      if (st.settings.sceneHeader) {
        const sc = st.scene || {};
        const chars = getChatCharacters(c, grp);
        const presSet = grp ? getPresentIds(grp, c) : new Set(chars.map((x) => x.id));
        const presLabels = chars.filter((x) => presSet.has(x.id)).map((x) => {
          const ps = st.presence_states?.[x.id];
          const icon = ps === "asleep" ? "💤" : ps === "unconscious" ? "😵" : ps === "distant" ? "📡" : "";
          return icon + x.name;
        });
        const viewLbl = st.settings.viewMode === "character" ? "👁 Character" : "👁 Author";
        html.push([
          '<div class="rp-scene-header" id="rp-scene-header">',
          '  <div class="rp-scene-meta">',
          '    <span class="rp-scene-chip" id="rp-sc-loc">📍 ' + esc(sc.location || "Set location") + '</span>',
          (sc.date || sc.time ? '    <span class="rp-scene-chip" id="rp-sc-time">🕐 ' + esc([sc.date, sc.time].filter(Boolean).join(", ")) + '</span>' : '    <span class="rp-scene-chip muted" id="rp-sc-time">🕐 Time</span>'),
          (sc.weather ? '    <span class="rp-scene-chip" id="rp-sc-weather">🌤 ' + esc(sc.weather) + '</span>' : ""),
          (presLabels.length ? '    <span class="rp-scene-chip">👥 ' + esc(presLabels.join(", ")) + '</span>' : ""),
          (st.settings.narratorMode ? '    <span class="rp-scene-chip accent">📖 Narrator</span>' : ""),
          (st.settings.viewMode !== "character" && st.settings.plotDirector !== "off" && st.director?.note ? '    <span class="rp-scene-chip" id="rp-sc-director" title="' + esc('Plot director (' + st.settings.plotDirector + '): ' + st.director.note + (st.director.setup ? ' | Thread: ' + st.director.setup : '')) + '">🎬 ' + esc(st.director.note.length > 72 ? st.director.note.slice(0, 71) + '…' : st.director.note) + '</span>' : ""),
          '  </div>',
          '  <div class="rp-scene-acts">',
          '    <button type="button" class="rp-mini-pill" id="rp-btn-viewmode" title="Toggle Author View vs Character View">' + viewLbl + '</button>',
          '    <button type="button" class="rp-mini-pill" id="rp-btn-skip1h" title="Skip 1 hour (+needs decay)">⏩ +1h</button>',
          '    <button type="button" class="rp-mini-pill" id="rp-btn-sc-edit" title="Edit scene header">✎</button>',
          '  </div>',
          '</div>',
        ].join(""));
      }
    }
    bar.innerHTML = html.join("");
    $("#rp-btn-more")?.addEventListener("click", openToolsSheet);
    const scHead = $("#rp-scene-header");
    scHead?.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      if (!window.matchMedia("(max-width: 820px)").matches) return;
      const open = scHead.classList.toggle("rp-sc-open");
      S.sceneOpen = open;
      scHead.setAttribute("aria-expanded", open ? "true" : "false");
    });
    if (scHead && S.sceneOpen) scHead.classList.add("rp-sc-open");
    $("#rp-btn-storymode")?.addEventListener("click", () => openStoryModeModal("settings"));
    $("#rp-btn-minds")?.addEventListener("click", () => openCharacterSpaceModal(null));
    $("#rp-btn-state")?.addEventListener("click", () => openStoryStateModal());
    $("#rp-btn-sc-edit")?.addEventListener("click", () => openStoryStateModal("scene"));
    $("#rp-btn-skip1h")?.addEventListener("click", () => performTimeSkip("1 hour"));
    $("#rp-btn-viewmode")?.addEventListener("click", async () => {
      if (!c) return;
      const cur = getViewMode(c);
      const nextMode = cur === "character" ? "author" : "character";
      await saveStoryState(c.id, (st) => ({ ...st, settings: { ...st.settings, viewMode: nextMode } }));
      renderBar(); renderMessages();
      toast(nextMode === "character" ? "Character View: others' private thoughts & needs hidden." : "Author View: all character minds visible.");
    });
    $("#rp-btn-persona")?.addEventListener("click", openPersonaModal);
    $("#rp-btn-lore")?.addEventListener("click", openLorebookModal);
    $("#rp-btn-story")?.addEventListener("click", () => openStoryModal("an"));
    $("#rp-btn-natural")?.addEventListener("click", () => openNaturalModal("settings"));
    $("#rp-btn-prompt")?.addEventListener("click", openPromptModal);
    $("#rp-btn-inspect")?.addEventListener("click", () => openInspectorModal(null));
    $("#rp-btn-scene")?.addEventListener("click", () => generateSceneImage(""));
    $("#rp-btn-auto")?.addEventListener("click", () => { if (S.autoRunning) stopAutoMode(); else startAutoMode(); });
    $("#rp-btn-grp-edit")?.addEventListener("click", () => { if (grp) openGroupModal(grp); });
    bar.querySelectorAll("[data-priv-char]").forEach((btn) => btn.addEventListener("click", () => openPrivateChatModal(btn.dataset.privChar)));
    bar.querySelectorAll("[data-pres]").forEach((dot) => dot.addEventListener("click", async (e) => {
      e.stopPropagation();
      const id = dot.dataset.pres;
      const isIn = dot.classList.contains("in");
      const mc = byId(S.characters, id);
      await setMemberPresence(id, isIn ? "leave" : "enter");
      if (mc) toast(mc.name + (isIn ? " marked absent from scene." : " returned to scene."));
    }));
    bar.querySelectorAll("[data-speak]").forEach((btn) => btn.addEventListener("click", () => {
      const mc = byId(S.characters, btn.dataset.speak);
      if (mc) runGeneration({ speakerChar: mc });
    }));
  }

  function createStreamingRow(name, avatar, isUser) {
    const row = document.createElement("div");
    row.className = "rp-msg" + (isUser ? " user" : "");
    row.innerHTML = '<div class="rp-msg-av">' + avHtml(avatar, name) + '</div>' +
      '<div class="rp-msg-main"><div class="rp-msg-head"><span class="rp-msg-name">' + esc(name) + '</span><span class="rp-msg-badge">generating…</span></div><div class="rp-msg-body md">…</div></div>';
    return row;
  }

  function paintStreamRow(row, content, reasoning) {
    const body = row?.querySelector(".rp-msg-body"); if (!body) return;
    const combined = (reasoning ? "<think>" + reasoning + "</think>\n\n" : "") + content;
    body.innerHTML = renderMarkdown(combined || "…");
    L.followIfAtBottom(false);
  }

  function renderMessages() {
    const box = $("#messages"); if (!box || !S.active) return;
    const c = currentChat();
    const empty = box.querySelector(":scope > #empty");
    if (empty) savedEmpty = empty;
    box.innerHTML = "";
    if (!c) {
      box.innerHTML = '<div class="empty"><div class="logo big">RP</div><h1>Roleplay Studio</h1><p class="muted">Create or import a character card in the sidebar, build a group party, or load a lorebook to start your story.</p><div class="row-btns" style="justify-content:center;margin-top:12px"><button type="button" class="btn primary" id="rp-empty-newchar">＋ New Character</button><button type="button" class="btn" id="rp-empty-imp">⤒ Import V2/V3 Card</button><button type="button" class="btn" id="rp-empty-grp">👥 New Group</button></div></div>';
      $("#rp-empty-newchar")?.addEventListener("click", () => openCharacterModal(null));
      $("#rp-empty-imp")?.addEventListener("click", triggerCardImport);
      $("#rp-empty-grp")?.addEventListener("click", () => openGroupModal(null));
      return;
    }
    if (isLocked()) {
      clearSpriteCache();
      clearTtsCache();
      hideTyping();
      const m = $("#rp-modal"); if (m) m.hidden = true;
      box.innerHTML = '<div class="rp-lock-banner"><h2>🔒 Roleplay hidden by Privacy Lock</h2><p class="muted">Unlock Privacy Lock to view messages, character portraits, and scene images.</p><button type="button" class="btn primary" id="rp-unlock-btn">Unlock Privacy Lock</button></div>';
      $("#rp-unlock-btn")?.addEventListener("click", async () => {
        if (!L.lazy.ready("comfy")) await L.lazy.need("comfy").catch(() => {});
        if (window.LMWComfy?.openVaultUnlock) window.LMWComfy.openVaultUnlock();
        else toast("Unlock Privacy Lock in ComfyUI mode.");
      });
      return;
    }
    const persona = activePersona();
    for (const m of S.messages) {
      const spChar = m.speaker_id ? byId(S.characters, m.speaker_id) : (m.role === "assistant" ? currentChar() : null);
      const name = m.role === "user" ? (persona?.name || m.speaker_name || "User") : (m.speaker_name || spChar?.name || "Character");
      const av = m.role === "user" ? (persona?.avatar || "") : (spChar?.avatar || "");
      const rawText = RP().activeSwipeText(m);
      const exThought = RP().extractThought(rawText);
      const rawThought = RP().activeSwipeThought(m) || exThought.thought;
      const viewMode = getViewMode(currentChat());
      const vFiltered = RP().filterForViewMode(viewMode, { characterId: m.speaker_id, thought: rawThought });
      const thought = vFiltered.showThought ? vFiltered.thought : "";
      const text = exThought.publicText || rawText;
      const thoughtHtml = thought ? '<details class="rp-thought"><summary>💭 Private thought</summary><div class="rp-thought-body">' + esc(thought) + '</div></details>' : "";
      const swipes = Array.isArray(m.swipes) && m.swipes.length ? m.swipes : [text];
      const sIdx = Math.max(0, Math.min(swipes.length - 1, Number(m.swipe_id) || 0));
      const row = document.createElement("div");
      row.className = "rp-msg " + (m.is_system || m.role === "system" ? "system" : m.role) + (m.hidden ? " hidden-ctx" : "") + (m.pinned ? " pinned" : "");
      row.dataset.id = m.id;
      const scenes = Array.isArray(m.extra?.scenes) ? m.extra.scenes : [];
      const scenesHtml = scenes.length ? '<div class="rp-scene-wrap">' + scenes.map((sc) => '<img class="rp-scene-img" src="' + esc(sc.url) + '" alt="Scene" loading="lazy" />').join("") + '</div>' : "";
      const swipeHtml = m.role === "assistant" ? '<span class="rp-swipes"><button type="button" data-act="prev" ' + (sIdx <= 0 ? "disabled" : "") + '>‹</button><span>' + (sIdx + 1) + "/" + swipes.length + '</span><button type="button" data-act="next" ' + (sIdx >= swipes.length - 1 ? "disabled" : "") + '>›</button><button type="button" data-act="regen" title="Generate new swipe">↻</button></span>' : "";
      const exprRes = (spChar && m.role === "assistant" && !isLocked()) ? RP().resolveCharacterExpression(spChar, getStoryState(c), { moodOverride: m.extra?.mood || "" }) : { emotion: null, entry: null, isEncrypted: false };
      const syncExprUrl = exprRes.entry && typeof exprRes.entry === "string" ? exprRes.entry : "";
      const avToShow = syncExprUrl || av;
      const avTitle = exprRes.emotion ? (name + " (" + exprRes.emotion + ")") : name;
      row.innerHTML = '<div class="rp-msg-av" title="' + esc(avTitle) + '">' + avHtml(avToShow, avTitle, spChar?.sealed) + '</div>' +
        '<div class="rp-msg-main">' +
        '  <div class="rp-msg-head"><span class="rp-msg-name">' + esc(name) + '</span>' +
        (m.extra?.whisper_to ? '<span class="rp-msg-badge whisper">🤫 Whisper' + (m.extra.whisper_to_name ? " → " + esc(m.extra.whisper_to_name) : "") + '</span>' : "") +
        (m.extra?.narrator ? '<span class="rp-msg-badge narrator">📖 Narrator</span>' : "") +
        (m.extra?.proactive ? '<span class="rp-msg-badge proactive">⚡ Proactive</span>' : "") +
        (m.extra?.world_event ? '<span class="rp-msg-badge event">🌩 World Event</span>' : "") +
        (m.extra?.scene_break ? '<span class="rp-msg-badge scene">🎬 Scene</span>' : "") +
        (m.pinned ? '<span class="rp-msg-badge pin">📌 Pinned</span>' : "") +
        (m.hidden ? '<span class="rp-msg-badge hid">Hidden</span>' : "") + '</div>' +
        '  <div class="rp-msg-body md">' + thoughtHtml + renderMarkdown(text) + '</div>' + scenesHtml +
        '  <div class="rp-msg-foot">' + swipeHtml +
        '    <button type="button" class="rp-act" data-act="edit">Edit</button>' +
        '    <button type="button" class="rp-act" data-act="branch" title="Fork new branch from here">🔀 Branch</button>' +
        (m.role === "assistant" ? '<button type="button" class="rp-act" data-act="cont">Continue</button>' : "") +
        '    <button type="button" class="rp-act' + (m.pinned ? " on" : "") + '" data-act="pin">' + (m.pinned ? "Unpin" : "Pin") + '</button>' +
        '    <button type="button" class="rp-act" data-act="hide">' + (m.hidden ? "Unhide" : "Hide") + '</button>' +
        (m.role === "assistant" ? '<button type="button" class="rp-act" data-act="speak" title="Play voice">▶</button>' : "") +
        '    <button type="button" class="rp-act" data-act="scene" title="Generate scene image">🎨</button>' +
        '    <button type="button" class="rp-act" data-act="del" title="Delete message">🗑</button>' +
        '    <button type="button" class="rp-act rp-msg-more" data-act="more" aria-label="Message actions" aria-expanded="false" title="Message actions">⋯</button>' +
        '  </div>' +
        '</div>';
      row.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-act]"); if (!btn) return;
        if (btn.dataset.act === "more") {
          const open = row.classList.toggle("rp-acts-open");
          btn.setAttribute("aria-expanded", open ? "true" : "false");
          return;
        }
        handleMsgAction(m, btn.dataset.act);
      });
      if (exprRes.isEncrypted && exprRes.entry) {
        const avBox = row.querySelector(".rp-msg-av");
        unsealSpriteEntry(exprRes.entry, (spChar?.id || "") + ":" + exprRes.emotion).then((url) => {
          if (url && avBox && document.body.contains(avBox) && !isLocked()) avBox.innerHTML = avHtml(url, avTitle, spChar?.sealed);
        }).catch(() => {});
      }
      box.appendChild(row);
    }
    if (S.typingInfo) renderTyping();
  }

  async function handleMsgAction(m, act) {
    const c = currentChat(); if (!c) return;
    if (act === "prev" || act === "next") {
      const upd = RP().setSwipe(m, act === "prev" ? -1 : 1);
      await patchRpMessage(m.id, { swipe_id: upd.swipe_id });
      renderMessages(); return;
    }
    if (act === "regen") {
      const sp = byId(S.characters, m.speaker_id) || currentChar();
      return runGeneration({ speakerChar: sp, swipeMsg: m });
    }
    if (act === "cont") {
      const sp = byId(S.characters, m.speaker_id) || currentChar();
      return runGeneration({ speakerChar: sp, mode: "continue", continueMsg: m });
    }
    if (act === "pin") { await patchRpMessage(m.id, { pinned: !m.pinned }); renderMessages(); return; }
    if (act === "hide") { await patchRpMessage(m.id, { hidden: !m.hidden }); renderMessages(); return; }
    if (act === "speak") {
      const sp = byId(S.characters, m.speaker_id) || currentChar();
      const btnEl = document.querySelector('.rp-msg[data-id="' + m.id + '"] .rp-act[data-act="speak"]');
      return speakTextWithVoice(RP().activeSwipeText(m), { char: sp, storyState: getStoryState(c), msgId: m.id, btnEl });
    }
    if (act === "scene") { return generateSceneImage(RP().activeSwipeText(m).slice(0, 400), m); }
    if (act === "edit") { openEditMessageModal(m); return; }
    if (act === "branch") {
      const forked = RP().forkMessagesAt(S.messages, m.id);
      const now = new Date().toISOString();
      const { data: newC, error } = await sb.from("rp_chats").insert({
        user_id: uid(), title: (c.title || "Story") + " (Branch)", character_id: c.character_id, group_id: c.group_id,
        persona_id: c.persona_id, parent_chat_id: c.id, branch_from_msg_id: m.id, author_note: c.author_note,
        summary: c.summary, summary_settings: c.summary_settings, memory_notes: c.memory_notes,
        template_preset: c.template_preset, sampler_preset: c.sampler_preset, sampler_override: c.sampler_override,
        model: c.model, sealed: c.sealed, created_at: now, updated_at: now,
      }).select().single();
      if (error) { toast(error.message, true); return; }
      if (forked.length) {
        await sb.from("rp_messages").insert(forked.map((fm) => ({ ...fm, user_id: uid(), chat_id: newC.id, created_at: now, updated_at: now })));
      }
      S.chats.unshift(newC);
      toast("Branched story created!");
      await openChat(newC.id); return;
    }
    if (act === "del") {
      if (!(await lmwAsk("Delete this message?", { ok: "Delete", danger: true }))) return;
      await sb.from("rp_messages").delete().eq("id", m.id);
      S.messages = S.messages.filter((x) => x.id !== m.id);
      renderMessages();
    }
  }

  // ---------- Modal Helper ----------

  function segControl(id, options, selected) {
    return '<div class="rp-seg" id="' + id + '-seg" role="radiogroup">' + options.map(([v, l]) => {
      const on = String(selected) === String(v);
      return '<button type="button" class="rp-seg-btn' + (on ? " active" : "") + '" role="radio" aria-checked="' + (on ? "true" : "false") + '" data-seg="' + esc(id) + '" data-value="' + esc(v) + '">' + esc(l) + '</button>';
    }).join("") + '</div>';
  }
  function bindSegControls(root) {
    (root || document).querySelectorAll(".rp-seg-btn").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "1";
      btn.addEventListener("click", () => {
        const id = btn.dataset.seg;
        const sel = document.getElementById(id);
        if (sel) {
          sel.value = btn.dataset.value;
          sel.dispatchEvent(new Event("change", { bubbles: true }));
        }
        const group = btn.parentElement;
        group?.querySelectorAll(".rp-seg-btn").forEach((b) => {
          const on = b === btn;
          b.classList.toggle("active", on);
          b.setAttribute("aria-checked", on ? "true" : "false");
        });
      });
    });
  }

  function showModal(title, bodyHtml, footHtml) {
    const root = $("#rp-modal-root");
    root.innerHTML = '<div class="rp-modal" role="dialog" aria-modal="true"><div class="rp-modal-card">' +
      '<div class="rp-modal-head"><h2>' + esc(title) + '</h2><button type="button" class="icon-btn" id="rp-m-close" aria-label="Close">✕</button></div>' +
      '<div class="rp-modal-body">' + bodyHtml + '</div>' +
      (footHtml ? '<div class="rp-modal-foot">' + footHtml + '</div>' : "") +
      '</div></div>';
    const close = () => { root.innerHTML = ""; };
    $("#rp-m-close").addEventListener("click", close);
    root.querySelector(".rp-modal").addEventListener("click", (e) => { if (e.target.classList.contains("rp-modal")) close(); });
    return { root, close };
  }

  function openEditMessageModal(m) {
    const cur = RP().activeSwipeText(m);
    const { close } = showModal("Edit Message", '<label class="rp-field"><span>Message text</span><textarea id="rp-ed-txt" rows="8">' + esc(cur) + '</textarea></label>', '<span class="spacer"></span><button type="button" class="btn" id="rp-ed-cancel">Cancel</button><button type="button" class="btn primary" id="rp-ed-save">Save</button>');
    $("#rp-ed-cancel").addEventListener("click", close);
    $("#rp-ed-save").addEventListener("click", async () => {
      const swipes = (Array.isArray(m.swipes) && m.swipes.length ? m.swipes : [cur]).slice();
      const idx = Math.max(0, Math.min(swipes.length - 1, Number(m.swipe_id) || 0));
      swipes[idx] = $("#rp-ed-txt").value;
      await patchRpMessage(m.id, { swipes });
      close(); renderMessages();
    });
  }

  // ---------- Character & Group Editor Hints ----------
  const RP_EDITOR_HINTS = {
    natFlow: "Slide left to let character conversations wind down sooner, or right to keep them talking longer.",
    natFuBase: "Chance (0–1) that a character joins in when the conversation has normal momentum; default 0.6.",
    natFuDecay: "When momentum is low or talk repeats, each earlier reply by a character multiplies their chance by this; default 0.8.",
    natFuBoost: "Extra chance for a character who was named in the last reply; a directly addressed character always responds.",
    natFuCap: "Hard limit on character replies after your last message; the conversation ends after a complete reply. Default 12.",

    chHeader: "Define a character the AI will play, or import one from a SillyTavern card.",
    chAvatar: "Picture shown beside their messages; upload any image and it will be resized automatically.",
    chExpressions: "Optional mood portraits per emotion (or SillyTavern sprite ZIP). Portraits switch with inner mood and are encrypted under Privacy Lock.",
    chVoice: "Optional voice clip and preview for this character. Reference clips are stored encrypted when Privacy Lock is on.",
    chVoiceEngine: "Pick Built-in (browser), Rig voices (Kokoro-82M), Custom voice clone (F5-TTS), or Story default.",
    chVoicePreset: "Preset Kokoro-82M voice used when Rig voices is active.",
    chVoiceSpeed: "Playback speed multiplier (0.5 slower to 2.0 faster; 1.0 is normal).",
    chVoicePitch: "Voice pitch adjustment (0.5 lower to 1.5 higher; 1.0 is normal).",
    chTransferNew: "Import a PNG or JSON card to create a separate character and open a new chat.",
    chTransferEdit: "Import creates a separate character; exports and Duplicate use your last saved version.",
    chName: "Displayed name that replaces {{char}} in text and lets others call on them in groups.",
    chTags: "Labels for searching the sidebar, separated by commas, e.g. crew, sci-fi, friend.",
    chDesc: "Their looks, background, and quirks, sent with every reply; use {{char}} and {{user}} for names.",
    chPers: "How they tend to act, e.g. shy but loyal; list a few traits briefly.",
    chScen: "The situation of the story, e.g. {{char}} meets {{user}} at a foggy harbor.",
    chFirst: "Their opening message in a new chat; write it in the tone and format you want.",
    chAlt: "Other solo-chat openings you can swipe through on the first message; separate them with a --- line.",
    chEx: "Sample exchanges showing their voice; start each with <START>, then write {{user}}: and {{char}}: lines.",
    chSys: "Replaces the prompt template's main instructions, e.g. write {{char}}'s replies as short letters; leave empty otherwise.",
    chPhi: "Last instructions the AI reads after the chat history, e.g. end {{char}}'s reply with an action.",
    chDp: "Reminder inserted into recent chat history, e.g. {{char}} hides a limp; leave empty to skip.",
    chDpd: "Number of messages before the end to place that reminder; choose 1–20, usually 4.",
    chTalk: "Use 0.1–1: higher values give more rule-based group turns and longer replies.",
    chNotes: "Notes for you only, such as recommended settings; not sent to the AI.",
    grpHeader: "Put several characters into one story and choose how they take turns speaking.",
    grpName: "Name shown in the sidebar and used for new chats, e.g. Silver Comet Crew.",
    grpTurn: "Chooses who replies after you send a message; compare the options below.",
    grpSmart: "The AI reads recent messages and picks several speakers, one speaker, or nobody.",
    grpNatural: "Uses the AI by default; turn that off in Natural to pick by mentions and talkativeness.",
    grpList: "Takes turns in the order members were added; uncheck and recheck a member to move them last.",
    grpManual: "Waits until you tap a member's avatar in the top bar to choose the speaker.",
    grpRandom: "Picks any unmuted member who is present, giving each of them an equal chance.",
    grpJoin: "Sets which character descriptions the AI receives when it writes a reply.",
    grpSwap: "Sends only the current speaker's description and personality, saving context space.",
    grpJoinAll: "Sends descriptions and personalities of present members, which uses more context space.",
    grpDelay: "Pause between automatic turns in milliseconds, e.g. 3500 equals 3.5 seconds; minimum 800.",
    grpScen: "Replaces every character's scenario with one shared setting; use {{user}} for your persona or leave empty.",
    grpSelf: "Turn on to let the last speaker speak again in rule-based Natural or Random turns.",
    grpSepChats: "Give each character their own private chat so they think alone and can't slip into another character's voice. Switching chats breaks LM Studio prompt caching (slower first token); older logs are trimmed by summaries.",
    grpMembers: "Tick the characters who belong to this group; untick one to remove them.",
    grpMute: "Mute keeps a character in the group but stops them speaking until you untick it.",
  };
  const edHint = (key) => '<small class="rp-editor-hint" id="rp-hint-' + key + '">' + esc(RP_EDITOR_HINTS[key]) + '</small>';
  const edTitle = (key, title) => '<span id="rp-title-' + key + '">' + title + '</span>' + edHint(key);
  const edAria = (key, more = "") => ' aria-labelledby="rp-title-' + key + '" aria-describedby="rp-hint-' + key + (more ? " " + more : "") + '"';
  const edOptions = (id, items) => '<span class="rp-editor-options"' + (id ? ' id="' + id + '"' : "") + '>' +
    items.map(([name, key]) => '<span class="rp-editor-option"><span>' + esc(name) + '</span>' + edHint(key) + '</span>').join("") + '</span>';
  function addEditorHeaderHint(root, key) {
    const h = root.querySelector(".rp-modal-head h2");
    const wrap = document.createElement("div");
    wrap.className = "rp-editor-heading";
    h.replaceWith(wrap);
    wrap.appendChild(h);
    wrap.insertAdjacentHTML("beforeend", edHint(key));
    h.id = "rp-title-" + key;
    const dialog = root.querySelector(".rp-modal");
    dialog.setAttribute("aria-labelledby", h.id);
    dialog.setAttribute("aria-describedby", "rp-hint-" + key);
  }

  // ---------- Character Editor Modal ----------
  function openCharacterModal(ch) {
    const isNew = !ch;
    const c = RP().normalizeCharacter(ch || {});
    let avatarData = c.avatar || "";
    const draftExpressions = { ...(c.card_meta?.expressions && typeof c.card_meta.expressions === "object" ? c.card_meta.expressions : {}) };
    const draftVoice = RP().normalizeVoiceConfig(c.card_meta?.voice);
    const body = [
      '<div class="rp-av-row"><div class="rp-av-preview" id="rp-ch-avprev">' + avHtml(avatarData, c.name) + '</div>',
      '  <div class="rp-editor-section"><strong>Avatar</strong>' + edHint("chAvatar") + '<div class="rp-editor-buttons"><label class="btn sm" style="margin:0;cursor:pointer">Upload Avatar<input id="rp-ch-avfile" type="file" accept="image/*" class="hidden" aria-describedby="rp-hint-chAvatar" /></label></div></div></div>',
      '<div class="rp-editor-section" role="group" aria-labelledby="rp-title-chTransfer" aria-describedby="rp-hint-' + (isNew ? "chTransferNew" : "chTransferEdit") + '"><strong id="rp-title-chTransfer">' + (isNew ? "Import Character Card" : "Import, Export & Duplicate") + '</strong>' + edHint(isNew ? "chTransferNew" : "chTransferEdit") + '<div class="rp-editor-buttons"><button type="button" class="btn sm" aria-describedby="rp-hint-' + (isNew ? "chTransferNew" : "chTransferEdit") + '" id="rp-ch-imp">⤒ Import PNG/JSON</button>',
      (!isNew ? '<button type="button" class="btn sm" aria-describedby="rp-hint-chTransferEdit" id="rp-ch-exppng">⤓ Export PNG</button><button type="button" class="btn sm" aria-describedby="rp-hint-chTransferEdit" id="rp-ch-expjson">⤓ Export V3 JSON</button><button type="button" class="btn sm" aria-describedby="rp-hint-chTransferEdit" id="rp-ch-dup">Duplicate</button>' : ""),
      '  </div></div>',
      '<details class="rp-expr-details" id="rp-ch-expr-box" style="margin:8px 0;border:1px solid var(--border);border-radius:10px;padding:8px 10px"><summary style="cursor:pointer;font-weight:600">🎭 Character Expressions (mood portraits)</summary><div class="rp-editor-section" style="margin-top:6px"><strong>Expressions</strong>' + edHint("chExpressions") +
      '  <div class="rp-editor-buttons" style="margin:6px 0;flex-wrap:wrap">',
      '    <label class="btn sm" style="margin:0;cursor:pointer">⤒ Import ST Sprite ZIP<input id="rp-ch-expr-zip" type="file" accept=".zip,application/zip" class="hidden" aria-describedby="rp-hint-chExpressions" /></label>',
      '    <button type="button" class="btn sm" id="rp-ch-expr-gen" aria-describedby="rp-hint-chExpressions">🎨 Generate missing (ComfyUI)</button>',
      '  </div>',
      '  <div id="rp-ch-expr-status" class="muted small" style="margin:4px 0"></div>',
      '  <div id="rp-ch-expr-grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(108px,1fr));gap:8px;margin-top:6px"></div>',
      '</div></details>',
      '<details class="rp-voice-details" id="rp-ch-voice-box" style="margin:8px 0;border:1px solid var(--border);border-radius:10px;padding:8px 10px"><summary style="cursor:pointer;font-weight:600">🔊 Character Voice</summary><div class="rp-editor-section" style="margin-top:6px"><strong>Voice</strong>' + edHint("chVoice") +
      '  <div class="rp-grid-2" style="margin-top:6px">',
      '    <label class="rp-field">' + edTitle("chVoiceEngine", "Engine") + '<select id="rp-ch-veng"' + edAria("chVoiceEngine") + '>' + [["", "Story default"], ["builtin", "Built-in (browser)"], ["rig", "Rig voices (Kokoro-82M)"], ["clone", "Custom voice (clone)"]].map(([v, l]) => '<option value="' + v + '"' + (draftVoice.engine === v ? " selected" : "") + '>' + l + '</option>').join("") + '</select></label>',
      '    <label class="rp-field">' + edTitle("chVoicePreset", "Kokoro preset voice") + '<select id="rp-ch-vpreset"' + edAria("chVoicePreset") + '>' + RP().KOKORO_VOICES.map((v) => '<option value="' + v + '"' + (draftVoice.voice === v ? " selected" : "") + '>' + v + '</option>').join("") + '</select></label>',
      '  </div>',
      '  <div class="rp-grid-2">',
      '    <label class="rp-field">' + edTitle("chVoiceSpeed", "Speed (0.5–2.0)") + '<input id="rp-ch-vspeed"' + edAria("chVoiceSpeed") + ' type="number" min="0.5" max="2" step="0.05" value="' + esc(String(draftVoice.speed)) + '" /></label>',
      '    <label class="rp-field">' + edTitle("chVoicePitch", "Pitch (0.5–1.5)") + '<input id="rp-ch-vpitch"' + edAria("chVoicePitch") + ' type="number" min="0.5" max="1.5" step="0.05" value="' + esc(String(draftVoice.pitch)) + '" /></label>',
      '  </div>',
      '  <div class="rp-editor-buttons" style="margin-top:6px;flex-wrap:wrap">',
      '    <label class="btn sm" style="margin:0;cursor:pointer">🎙 Upload clone clip (5–15s)<input id="rp-ch-vclip" type="file" accept="audio/*" class="hidden" aria-describedby="rp-hint-chVoice" /></label>',
      '    <button type="button" class="btn sm" id="rp-ch-vprev" aria-describedby="rp-hint-chVoice">▶ Preview voice</button>',
      '  </div>',
      '  <div id="rp-ch-vstatus" class="muted small" style="margin-top:4px">' + (draftVoice.cloneClip ? "Clone reference clip attached." : "") + '</div>',
      '</div></details>',
      '<div class="rp-grid-2">',
      '  <label class="rp-field">' + edTitle("chName", "Name") + '<input id="rp-ch-name"' + edAria("chName") + ' type="text" value="' + esc(c.name) + '" /></label>',
      '  <label class="rp-field">' + edTitle("chTags", "Tags (comma-separated)") + '<input id="rp-ch-tags"' + edAria("chTags") + ' type="text" value="' + esc((c.tags || []).join(", ")) + '" /></label>',
      '</div>',
      '<label class="rp-field">' + edTitle("chDesc", "Description") + '<textarea id="rp-ch-desc"' + edAria("chDesc") + ' rows="3">' + esc(c.description) + '</textarea></label>',
      '<div class="rp-grid-2">',
      '  <label class="rp-field">' + edTitle("chPers", "Personality") + '<textarea id="rp-ch-pers"' + edAria("chPers") + ' rows="2">' + esc(c.personality) + '</textarea></label>',
      '  <label class="rp-field">' + edTitle("chScen", "Scenario") + '<textarea id="rp-ch-scen"' + edAria("chScen") + ' rows="2">' + esc(c.scenario) + '</textarea></label>',
      '</div>',
      '<label class="rp-field">' + edTitle("chFirst", "First Message (Greeting)") + '<textarea id="rp-ch-first"' + edAria("chFirst") + ' rows="3">' + esc(c.first_mes) + '</textarea></label>',
      '<label class="rp-field">' + edTitle("chAlt", "Alternate Greetings (separated by ---)") + '<textarea id="rp-ch-alt"' + edAria("chAlt") + ' rows="2">' + esc((c.alternate_greetings || []).join("\n---\n")) + '</textarea></label>',
      '<label class="rp-field">' + edTitle("chEx", "Example Dialogue (&lt;START&gt; blocks)") + '<textarea id="rp-ch-ex"' + edAria("chEx") + ' rows="2">' + esc(c.mes_example) + '</textarea></label>',
      '<div class="rp-grid-2">',
      '  <label class="rp-field">' + edTitle("chSys", "System Prompt Override") + '<textarea id="rp-ch-sys"' + edAria("chSys") + ' rows="2">' + esc(c.system_prompt) + '</textarea></label>',
      '  <label class="rp-field">' + edTitle("chPhi", "Post-History Instructions") + '<textarea id="rp-ch-phi"' + edAria("chPhi") + ' rows="2">' + esc(c.post_history_instructions) + '</textarea></label>',
      '</div>',
      '<div class="rp-grid-3">',
      '  <label class="rp-field">' + edTitle("chDp", "Depth Prompt") + '<input id="rp-ch-dp"' + edAria("chDp") + ' type="text" value="' + esc(c.depth_prompt?.prompt || "") + '" /></label>',
      '  <label class="rp-field">' + edTitle("chDpd", "Depth") + '<input id="rp-ch-dpd"' + edAria("chDpd") + ' type="number" min="0" max="20" value="' + esc(String(c.depth_prompt?.depth ?? 4)) + '" /></label>',
      '  <label class="rp-field">' + edTitle("chTalk", "Talkativeness (0–1)") + '<input id="rp-ch-talk"' + edAria("chTalk") + ' type="number" min="0" max="1" step="0.05" value="' + esc(String(c.talkativeness)) + '" /></label>',
      '</div>',
      '<label class="rp-field">' + edTitle("chNotes", "Creator Notes") + '<textarea id="rp-ch-notes"' + edAria("chNotes") + ' rows="2">' + esc(c.creator_notes) + '</textarea></label>',
    ].join("");
    const foot = '<span class="spacer"></span><button type="button" class="btn" id="rp-ch-cancel">Cancel</button><button type="button" class="btn primary" id="rp-ch-save">' + (isNew ? "Create Character" : "Save Changes") + '</button>';
    const { root, close } = showModal(isNew ? "New Character" : "Edit Character: " + c.name, body, foot);
    addEditorHeaderHint(root, "chHeader");
    $("#rp-ch-cancel").addEventListener("click", close);
    $("#rp-ch-imp").addEventListener("click", () => { close(); triggerCardImport(); });
    $("#rp-ch-avfile").addEventListener("change", async (e) => {
      const f = e.target.files?.[0]; if (!f) return;
      avatarData = await compressAvatar(f, 256);
      $("#rp-ch-avprev").innerHTML = avHtml(avatarData, $("#rp-ch-name").value);
    });
    $("#rp-ch-expjson")?.addEventListener("click", () => {
      const book = ch.embedded_lorebook_id ? byId(S.lorebooks, ch.embedded_lorebook_id) : null;
      const json = RP().exportCharacterCardJson(ch, book, book ? (S.entriesByBook.get(book.id) || []) : [], 3);
      downloadText(JSON.stringify(json, null, 2), (ch.name || "character") + ".v3.json", "application/json");
    });
    $("#rp-ch-exppng")?.addEventListener("click", () => {
      const book = ch.embedded_lorebook_id ? byId(S.lorebooks, ch.embedded_lorebook_id) : null;
      const bytes = RP().exportCharacterCardPng(RP().DEFAULT_PNG_1X1, ch, book, book ? (S.entriesByBook.get(book.id) || []) : []);
      const blob = new Blob([bytes], { type: "image/png" });
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = (ch.name || "character") + ".card.png"; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    });
    $("#rp-ch-dup")?.addEventListener("click", async () => {
      const copy = { ...ch, name: ch.name + " (Copy)", user_id: uid(), created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
      delete copy.id;
      const { data, error } = await sb.from("rp_characters").insert(copy).select().single();
      if (!error && data) { S.characters.unshift(data); close(); renderSidebar(); toast("Character duplicated"); }
    });
    {
      const exprGrid = $("#rp-ch-expr-grid");
      const exprStatus = $("#rp-ch-expr-status");
      const renderExprGrid = () => {
        if (!exprGrid) return;
        const keys = [...new Set([...RP().CORE_EXPRESSION_EMOTIONS, ...Object.keys(draftExpressions)])];
        exprGrid.innerHTML = keys.map((em) => {
          const has = !!draftExpressions[em];
          const syncSrc = typeof draftExpressions[em] === "string" ? draftExpressions[em] : "";
          return '<div class="rp-expr-slot" data-em="' + esc(em) + '" style="border:1px solid var(--border);border-radius:8px;padding:6px;text-align:center">' +
            '<div class="rp-expr-thumb" style="width:56px;height:56px;margin:0 auto 4px;border-radius:8px;overflow:hidden;background:var(--bg2);display:flex;align-items:center;justify-content:center">' +
            (syncSrc ? '<img src="' + esc(syncSrc) + '" alt="' + esc(em) + '" loading="lazy" style="width:100%;height:100%;object-fit:cover" />' : (has ? '🔒' : '·')) + '</div>' +
            '<div class="small" style="margin-bottom:4px">' + esc(em) + '</div>' +
            '<div style="display:flex;gap:4px;justify-content:center"><label class="btn sm" style="margin:0;padding:2px 6px;font-size:11px;cursor:pointer">Upload<input id="rp-expr-up-' + esc(em) + '" type="file" accept="image/*" class="hidden rp-expr-up" data-em="' + esc(em) + '" aria-describedby="rp-hint-chExpressions" /></label>' +
            (has ? '<button type="button" class="btn sm rp-expr-del" data-em="' + esc(em) + '" style="padding:2px 6px;font-size:11px">✕</button>' : '') + '</div></div>';
        }).join("");
        for (const em of keys) {
          const ent = draftExpressions[em];
          if (ent && typeof ent === "object" && ent.enc) {
            const thumb = exprGrid.querySelector('.rp-expr-slot[data-em="' + em + '"] .rp-expr-thumb');
            unsealSpriteEntry(ent, (c.id || "new") + ":" + em).then((url) => {
              if (url && thumb && document.body.contains(thumb) && !isLocked()) thumb.innerHTML = '<img src="' + esc(url) + '" alt="' + esc(em) + '" loading="lazy" style="width:100%;height:100%;object-fit:cover" />';
            }).catch(() => {});
          }
        }
        exprGrid.querySelectorAll(".rp-expr-up").forEach((inp) => inp.addEventListener("change", async (ev) => {
          const f = ev.target.files?.[0]; const em = inp.dataset.em; if (!f || !em) return;
          const dataUrl = await compressAvatar(f, 256);
          draftExpressions[em] = await sealSpriteDataUrl(dataUrl);
          renderExprGrid();
        }));
        exprGrid.querySelectorAll(".rp-expr-del").forEach((btn) => btn.addEventListener("click", () => {
          delete draftExpressions[btn.dataset.em];
          renderExprGrid();
        }));
      };
      renderExprGrid();
      $("#rp-ch-expr-zip")?.addEventListener("change", async (ev) => {
        const f = ev.target.files?.[0]; if (!f) return;
        if (exprStatus) exprStatus.textContent = "Reading sprite ZIP…";
        try {
          const entries = RP().parseZipDirectory(new Uint8Array(await f.arrayBuffer()));
          let imported = 0;
          for (const ent of entries) {
            if (!/\.(png|jpe?g|webp|gif)$/i.test(ent.name) || ent.name.includes("__MACOSX")) continue;
            const em = RP().normalizeEmotionKey(ent.name);
            if (!em) continue;
            const raw = await inflateZipEntry(ent);
            if (!raw) continue;
            const mime = /\.webp$/i.test(ent.name) ? "image/webp" : /\.jpe?g$/i.test(ent.name) ? "image/jpeg" : "image/png";
            const dataUrl = await compressAvatar(new Blob([raw], { type: mime }), 256);
            draftExpressions[em] = await sealSpriteDataUrl(dataUrl);
            imported++;
          }
          renderExprGrid();
          if (exprStatus) exprStatus.textContent = imported ? ("Imported " + imported + " expression sprite" + (imported === 1 ? "" : "s") + ".") : "No matching emotion images found in ZIP.";
        } catch (err) { if (exprStatus) exprStatus.textContent = "ZIP import failed: " + (err.message || err); }
      });
      $("#rp-ch-expr-gen")?.addEventListener("click", async () => {
        if (isLocked()) { toast("Unlock Privacy Lock first.", true); return; }
        const missing = RP().CORE_EXPRESSION_EMOTIONS.filter((em) => !draftExpressions[em]);
        if (!missing.length) { toast("All core expressions already have sprites."); return; }
        const ok = await lmwAsk("Generate " + missing.length + " missing expression portraits via ComfyUI?", "Uses your rig's locked ComfyUI image path for: " + missing.join(", ") + ".", "Generate", "Cancel");
        if (!ok) return;
        const chName = $("#rp-ch-name")?.value.trim() || c.name || "Character";
        const chDesc = ($("#rp-ch-desc")?.value || c.description || "").slice(0, 220);
        let done = 0;
        for (const em of missing) {
          if (exprStatus) exprStatus.textContent = "Generating " + em + " (" + (done + 1) + "/" + missing.length + ")…";
          try {
            const prompt = "portrait headshot of " + chName + ", " + em + " facial expression, " + chDesc;
            const res = await fetch(L.rigBase + "/api/images/generate", {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: "Bearer " + helperToken(), ...vaultHeaders() },
              body: JSON.stringify({ args: { prompt, width: 512, height: 512 }, convId: S.currentChatId || "expr" }),
            });
            if (!res.ok) throw new Error("HTTP " + res.status);
            const txt = await res.text();
            let result = null;
            for (const line of txt.split("\n").filter(Boolean)) { try { const j = JSON.parse(line); if (j.type === "result") result = j; } catch {} }
            if (!result || !result.ok || !result.image?.filename) continue;
            const vRes = await fetch(L.rigBase + "/api/comfyui/view?filename=" + encodeURIComponent(result.image.filename) + "&subfolder=" + encodeURIComponent(result.image.subfolder || "") + "&type=" + encodeURIComponent(result.image.type || "output"), { headers: { Authorization: "Bearer " + helperToken(), ...vaultHeaders() } });
            if (!vRes.ok) continue;
            const dataUrl = await compressAvatar(await vRes.blob(), 256);
            draftExpressions[em] = await sealSpriteDataUrl(dataUrl);
            done++;
            renderExprGrid();
          } catch {}
        }
        if (exprStatus) exprStatus.textContent = done ? ("Generated " + done + " expression portrait" + (done === 1 ? "" : "s") + ".") : "Could not generate expressions (is ComfyUI ready?).";
      });
    }
    $("#rp-ch-vclip")?.addEventListener("change", async (ev) => {
      const f = ev.target.files?.[0]; if (!f) return;
      if (f.size > 4 * 1024 * 1024) { toast("Voice clip must be under 4 MB (5–15s).", true); return; }
      const u8 = new Uint8Array(await f.arrayBuffer());
      let b = ""; for (let i = 0; i < u8.length; i++) b += String.fromCharCode(u8[i]);
      const dataUrl = "data:" + (f.type || "audio/wav") + ";base64," + btoa(b);
      draftVoice.cloneClip = await sealSpriteDataUrl(dataUrl);
      const stEl = $("#rp-ch-vstatus");
      if (stEl) stEl.textContent = "Clone clip saved" + (window.LMWComfy?.vaultSecret?.() ? " (encrypted)." : ".");
    });
    $("#rp-ch-vprev")?.addEventListener("click", () => {
      const previewChar = {
        id: c.id || "preview", name: $("#rp-ch-name")?.value.trim() || c.name || "Character",
        card_meta: { voice: { ...draftVoice, engine: $("#rp-ch-veng")?.value || "", voice: $("#rp-ch-vpreset")?.value || "af_heart", speed: Number($("#rp-ch-vspeed")?.value) || 1.0, pitch: Number($("#rp-ch-vpitch")?.value) || 1.0 } },
      };
      speakTextWithVoice('"Hello! This is how ' + previewChar.name + ' sounds."', { char: previewChar });
    });
    $("#rp-ch-save").addEventListener("click", async () => {
      const now = new Date().toISOString();
      const payload = {
        user_id: uid(), name: $("#rp-ch-name").value.trim() || "Unnamed", avatar: avatarData,
        description: $("#rp-ch-desc").value, personality: $("#rp-ch-pers").value, scenario: $("#rp-ch-scen").value,
        first_mes: $("#rp-ch-first").value,
        alternate_greetings: $("#rp-ch-alt").value.split(/\n---\n/).map((x) => x.trim()).filter(Boolean),
        mes_example: $("#rp-ch-ex").value, system_prompt: $("#rp-ch-sys").value,
        post_history_instructions: $("#rp-ch-phi").value, creator_notes: $("#rp-ch-notes").value,
        tags: $("#rp-ch-tags").value.split(",").map((x) => x.trim()).filter(Boolean),
        depth_prompt: { prompt: $("#rp-ch-dp").value, depth: Number($("#rp-ch-dpd").value) || 4, role: "system" },
        talkativeness: Math.max(0, Math.min(1, Number($("#rp-ch-talk").value) || 0.5)),
        card_meta: { ...(c.card_meta || {}), expressions: draftExpressions, voice: { ...draftVoice, engine: $("#rp-ch-veng")?.value || "", voice: $("#rp-ch-vpreset")?.value || "af_heart", speed: Number($("#rp-ch-vspeed")?.value) || 1.0, pitch: Number($("#rp-ch-vpitch")?.value) || 1.0 } },
        updated_at: now,
      };
      if (isNew) {
        payload.created_at = now;
        const { data, error } = await sb.from("rp_characters").insert(payload).select().single();
        if (error) { toast(error.message, true); return; }
        S.characters.unshift(data); close(); renderSidebar(); toast("Character created");
        await startChatWithCharacter(data.id);
      } else {
        const { data, error } = await sb.from("rp_characters").update(payload).eq("id", ch.id).select().single();
        if (error) { toast(error.message, true); return; }
        Object.assign(ch, data); close(); renderAll(); toast("Character saved");
      }
    });
  }

  // ---------- Card & JSONL Import/Export ----------
  function triggerCardImport() { $("#rp-file-card").value = ""; $("#rp-file-card").click(); }
  async function handleCardFileSelected(e) {
    const f = e.target.files?.[0]; if (!f || !uid()) return;
    try {
      let res, avatarData = "";
      if (f.name.toLowerCase().endsWith(".png") || f.type === "image/png") {
        const buf = new Uint8Array(await f.arrayBuffer());
        res = RP().importCharacterCardPng(buf);
        avatarData = await compressAvatar(f, 256).catch(() => "");
      } else {
        res = RP().importCharacterCardJson(await f.text());
      }
      const now = new Date().toISOString();
      let embeddedBookId = null;
      if (res.lorebook && res.lorebook.entries?.length) {
        const { data: bk } = await sb.from("rp_lorebooks").insert({
          user_id: uid(), name: res.lorebook.name, description: res.lorebook.description || "", scope: "character",
          scan_depth: res.lorebook.scan_depth, token_budget: res.lorebook.token_budget, recursive: res.lorebook.recursive,
          created_at: now, updated_at: now,
        }).select().single();
        if (bk) {
          embeddedBookId = bk.id;
          S.lorebooks.unshift(bk);
          const rows = res.lorebook.entries.map((en) => { const copy = { ...en, user_id: uid(), lorebook_id: bk.id, created_at: now, updated_at: now }; delete copy.id; return copy; });
          const { data: ins } = await sb.from("rp_lorebook_entries").insert(rows).select();
          S.entriesByBook.set(bk.id, ins || []);
        }
      }
      const chRow = { ...res.character, avatar: avatarData || res.character.avatar || "", embedded_lorebook_id: embeddedBookId, user_id: uid(), created_at: now, updated_at: now };
      delete chRow.id;
      const { data: saved, error } = await sb.from("rp_characters").insert(chRow).select().single();
      if (error) throw error;
      if (embeddedBookId) await sb.from("rp_lorebooks").update({ character_id: saved.id }).eq("id", embeddedBookId);
      S.characters.unshift(saved);
      toast("Imported " + saved.name + (embeddedBookId ? " + embedded lorebook" : ""));
      await startChatWithCharacter(saved.id);
    } catch (err) { toast("Import failed: " + (err.message || err), true); }
  }

  async function exportCurrentOrChatJsonl(chat) {
    const c = chat || currentChat(); if (!c) return;
    const msgs = c.id === S.currentChatId ? S.messages : ((await sb.from("rp_messages").select("*").eq("chat_id", c.id).order("seq", { ascending: true })).data || []);
    const ch = c.character_id ? byId(S.characters, c.character_id) : null;
    const jsonl = RP().exportChatJsonl(c, msgs, { userName: activePersona().name, charName: ch?.name || c.title });
    downloadText(jsonl, (c.title || "chat").replace(/[^a-z0-9_-]+/gi, "_") + ".jsonl", "application/x-ndjson");
  }

  function triggerJsonlImport() { $("#rp-file-jsonl").value = ""; $("#rp-file-jsonl").click(); }
  async function handleJsonlFileSelected(e) {
    const f = e.target.files?.[0]; if (!f || !uid()) return;
    try {
      const parsed = RP().importChatJsonl(await f.text());
      const now = new Date().toISOString();
      const { data: c, error } = await sb.from("rp_chats").insert({
        user_id: uid(), title: parsed.meta?.chat_metadata?.title || f.name.replace(/\.jsonl$/i, ""),
        character_id: S.currentCharId, group_id: S.currentGroupId, summary: parsed.meta?.chat_metadata?.summary || "",
        created_at: now, updated_at: now,
      }).select().single();
      if (error) throw error;
      if (parsed.messages.length) {
        await sb.from("rp_messages").insert(parsed.messages.map((m, i) => ({ ...m, user_id: uid(), chat_id: c.id, seq: i })));
      }
      S.chats.unshift(c); toast("Imported JSONL story (" + parsed.messages.length + " messages)");
      await openChat(c.id);
    } catch (err) { toast("JSONL import failed: " + (err.message || err), true); }
  }

  // ---------- Group Editor Modal ----------
  function openGroupModal(grp) {
    const isNew = !grp;
    const g = grp ? { ...grp, members: (grp.members || []).map((m) => ({ ...m })) } : { name: "New Party", members: [], activation_strategy: "natural_smart", auto_delay_ms: 3500, join_mode: "swap", scenario_override: "", allow_self_response: false };
    const renderMembers = () => {
      const box = $("#rp-grp-memlist"); if (!box) return;
      box.innerHTML = S.characters.map((ch) => {
        const mem = g.members.find((m) => m.character_id === ch.id);
        return '<div class="rp-entry-row"><label style="display:flex;align-items:center;gap:8px;flex:1;margin:0;cursor:pointer"><input type="checkbox" aria-describedby="rp-hint-grpMembers" data-cid="' + esc(ch.id) + '" ' + (mem ? "checked" : "") + ' /> <strong>' + esc(ch.name) + '</strong></label>' +
          (mem ? '<label style="display:flex;align-items:center;gap:4px;margin:0;font-size:12px"><input type="checkbox" aria-describedby="rp-hint-grpMute" data-mute="' + esc(ch.id) + '" ' + (mem.muted ? "checked" : "") + ' /> Mute</label>' : "") + '</div>';
      }).join("") || '<div class="muted small">Create characters first to add them to a group.</div>';
      box.querySelectorAll("[data-cid]").forEach((cb) => cb.addEventListener("change", () => {
        if (cb.checked) { if (!g.members.some((m) => m.character_id === cb.dataset.cid)) g.members.push({ character_id: cb.dataset.cid, muted: false }); }
        else g.members = g.members.filter((m) => m.character_id !== cb.dataset.cid);
        renderMembers();
      }));
      box.querySelectorAll("[data-mute]").forEach((cb) => cb.addEventListener("change", () => {
        const m = g.members.find((x) => x.character_id === cb.dataset.mute); if (m) m.muted = cb.checked;
      }));
    };
    const body = [
      '<label class="rp-field">' + edTitle("grpName", "Group Name") + '<input id="rp-grp-name"' + edAria("grpName") + ' type="text" value="' + esc(g.name) + '" /></label>',
      '  <label class="rp-field">' + edTitle("grpTurn", "Turn Order") + edOptions("rp-grp-turn-options", [["Natural (smart)", "grpSmart"], ["Natural (rules)", "grpNatural"], ["Round-robin", "grpList"], ["Manual", "grpManual"], ["Random", "grpRandom"]]) + '<select id="rp-grp-strat"' + edAria("grpTurn", "rp-grp-turn-options") + '><option value="natural_smart">Natural (smart — model chooses)</option><option value="natural">Natural (rules — mentions & talkativeness)</option><option value="list">Round-robin (list)</option><option value="manual">Manual (tap avatar)</option><option value="pooled">Random (pooled)</option></select></label>',
      '<div class="rp-grid-2">',
      '  <label class="rp-field">' + edTitle("grpJoin", "Join Mode") + edOptions("", [["Swap active card", "grpSwap"], ["Join all descriptions", "grpJoinAll"]]) + '<select id="rp-grp-join"' + edAria("grpJoin", "rp-hint-grpSwap rp-hint-grpJoinAll") + '><option value="swap">Swap active card</option><option value="join">Join all descriptions</option></select></label>',
      '  <label class="rp-field">' + edTitle("grpDelay", "Auto Delay (ms)") + '<input id="rp-grp-delay"' + edAria("grpDelay") + ' type="number" min="800" max="30000" step="200" value="' + esc(String(g.auto_delay_ms || 3500)) + '" /></label>',
      '</div>',
      '<label class="rp-field">' + edTitle("grpScen", "Group Scenario Override") + '<textarea id="rp-grp-scen"' + edAria("grpScen") + ' rows="2">' + esc(g.scenario_override || "") + '</textarea></label>',
      '<label class="row-check rp-editor-check"><input id="rp-grp-self" type="checkbox" ' + (g.allow_self_response ? "checked" : "") + edAria("grpSelf") + ' /> <span class="rp-editor-checktext">' + edTitle("grpSelf", "Allow character to reply to themselves") + '</span></label>',
      '<label class="row-check rp-editor-check"><input id="rp-grp-sepchats" type="checkbox" ' + (g.natural_settings?.separateChats ? "checked" : "") + edAria("grpSepChats") + ' /> <span class="rp-editor-checktext">' + edTitle("grpSepChats", "Separate character chats") + '</span></label>',
      '<div class="rp-editor-section" role="group" aria-labelledby="rp-title-grpMembers" aria-describedby="rp-hint-grpMembers rp-hint-grpMute"><strong id="rp-title-grpMembers">Members</strong>' + edHint("grpMembers") + edHint("grpMute") + '<div id="rp-grp-memlist" class="rp-list-box" style="margin-top:4px"></div></div>',
    ].join("");
    const { root, close } = showModal(isNew ? "New Group Chat" : "Edit Group: " + g.name, body, '<span class="spacer"></span><button type="button" class="btn" id="rp-grp-cancel">Cancel</button><button type="button" class="btn primary" id="rp-grp-save">Save Group</button>');
    addEditorHeaderHint(root, "grpHeader");
    $("#rp-grp-strat").value = g.activation_strategy || "natural_smart";
    $("#rp-grp-join").value = g.join_mode || "swap";
    renderMembers();
    $("#rp-grp-cancel").addEventListener("click", close);
    $("#rp-grp-save").addEventListener("click", async () => {
      const now = new Date().toISOString();
      const payload = {
        user_id: uid(), name: $("#rp-grp-name").value.trim() || "Group", members: g.members,
        activation_strategy: $("#rp-grp-strat").value, join_mode: $("#rp-grp-join").value,
        auto_delay_ms: Math.max(800, Number($("#rp-grp-delay").value) || 3500),
        scenario_override: $("#rp-grp-scen").value, allow_self_response: $("#rp-grp-self").checked,
        natural_settings: { ...(g.natural_settings && typeof g.natural_settings === "object" ? g.natural_settings : {}), separateChats: $("#rp-grp-sepchats").checked },
        updated_at: now,
      };
      if (isNew) {
        payload.created_at = now;
        const { data, error } = await sb.from("rp_groups").insert(payload).select().single();
        if (error) { toast(error.message, true); return; }
        S.groups.unshift(data); close(); renderSidebar(); toast("Group created");
        await startChatWithGroup(data.id);
      } else {
        const { data, error } = await sb.from("rp_groups").update(payload).eq("id", grp.id).select().single();
        if (error) { toast(error.message, true); return; }
        const turnedOnSep = !!(data.natural_settings?.separateChats) && !grp.natural_settings?.separateChats;
        Object.assign(grp, data);
        const curC = currentChat();
        if (curC && curC.group_id === grp.id) {
          const curNat = getNaturalState(curC).settings || {};
          await saveNaturalState(curC.id, { settings: { ...curNat, separateChats: !!data.natural_settings?.separateChats } });
          if (turnedOnSep) await seedPrivateChatsForCurrentChat(curC, grp);
        }
        close(); renderAll(); toast("Group saved");
      }
    });
  }

  // ---------- Persona Manager Modal ----------
  function openPersonaModal() {
    const c = currentChat();
    let editId = activePersona()?.id || null;
    const draw = () => {
      const cur = byId(S.personas, editId) || { name: "", description: "", position: "in_prompt", depth: 2, role: "system", is_default: false };
      const listHtml = S.personas.map((p) => '<div class="rp-entry-row' + (p.id === editId ? " selected" : "") + '" data-pid="' + esc(p.id) + '"><strong style="flex:1">' + esc(p.name) + (p.is_default ? " ★" : "") + (c?.persona_id === p.id ? " 🔒" : "") + '</strong><button type="button" class="btn sm" data-lock="' + esc(p.id) + '">Use in Chat</button></div>').join("") || '<div class="muted small">No saved personas yet.</div>';
      const body = [
        '<div style="display:flex;gap:8px;align-items:center"><strong style="flex:1">Your Personas</strong><button type="button" class="btn sm primary" id="rp-p-new">＋ New Persona</button></div>',
        '<div class="rp-list-box" id="rp-p-list">' + listHtml + '</div>',
        '<div class="rp-grid-2"><label class="rp-field"><span>Name</span><input id="rp-p-name" type="text" value="' + esc(cur.name || "") + '" /></label>',
        '<label class="rp-field"><span>Injection Position</span><select id="rp-p-pos"><option value="in_prompt">In System Prompt</option><option value="at_depth">At Depth</option></select></label></div>',
        '<label class="rp-field"><span>Description</span><textarea id="rp-p-desc" rows="3">' + esc(cur.description || "") + '</textarea></label>',
        '<div class="rp-grid-2"><label class="rp-field"><span>Depth (when At Depth)</span><input id="rp-p-depth" type="number" min="0" max="20" value="' + esc(String(cur.depth ?? 2)) + '" /></label>',
        '<label class="row-check" style="margin-top:22px"><input id="rp-p-def" type="checkbox" ' + (cur.is_default ? "checked" : "") + ' /> Default persona</label></div>',
      ].join("");
      const foot = (editId ? '<button type="button" class="btn danger" id="rp-p-del">Delete</button>' : "") + '<span class="spacer"></span><button type="button" class="btn primary" id="rp-p-save">Save Persona</button>';
      const { close } = showModal("Personas", body, foot);
      $("#rp-p-pos").value = cur.position || "in_prompt";
      $("#rp-p-new").addEventListener("click", () => { editId = null; draw(); });
      $("#rp-p-list").querySelectorAll("[data-pid]").forEach((row) => row.addEventListener("click", async (e) => {
        const lockBtn = e.target.closest("[data-lock]");
        if (lockBtn && c) { await patchChat(c.id, { persona_id: lockBtn.dataset.lock }); renderAll(); toast("Persona locked to this story"); close(); return; }
        editId = row.dataset.pid; draw();
      }));
      $("#rp-p-del")?.addEventListener("click", async () => {
        await sb.from("rp_personas").delete().eq("id", editId);
        S.personas = S.personas.filter((x) => x.id !== editId); editId = S.personas[0]?.id || null; draw();
      });
      $("#rp-p-save").addEventListener("click", async () => {
        const now = new Date().toISOString();
        const payload = { user_id: uid(), name: $("#rp-p-name").value.trim() || "User", description: $("#rp-p-desc").value, position: $("#rp-p-pos").value, depth: Number($("#rp-p-depth").value) || 2, is_default: $("#rp-p-def").checked, updated_at: now };
        if (payload.is_default) { for (const p of S.personas) p.is_default = false; await sb.from("rp_personas").update({ is_default: false }).eq("user_id", uid()); }
        if (editId) {
          const { data } = await sb.from("rp_personas").update(payload).eq("id", editId).select().single();
          if (data) Object.assign(byId(S.personas, editId), data);
        } else {
          payload.created_at = now;
          const { data } = await sb.from("rp_personas").insert(payload).select().single();
          if (data) { S.personas.unshift(data); editId = data.id; }
        }
        renderAll(); toast("Persona saved"); draw();
      });
    };
    draw();
  }

  // ---------- World Info / Lorebook Editor Modal ----------
  let activeBookId = null;
  function openLorebookModal() {
    if (!activeBookId && S.lorebooks.length) activeBookId = S.lorebooks[0].id;
    let editEntryId = null, entrySearch = "";
    const draw = () => {
      const book = byId(S.lorebooks, activeBookId);
      const entries = book ? (S.entriesByBook.get(book.id) || []) : [];
      const filtered = entries.filter((e) => !entrySearch || (e.comment || "").toLowerCase().includes(entrySearch) || (e.keys || []).some((k) => k.toLowerCase().includes(entrySearch)) || (e.content || "").toLowerCase().includes(entrySearch));
      const curE = editEntryId ? byId(entries, editEntryId) : null;
      const bookOpts = S.lorebooks.map((b) => '<option value="' + esc(b.id) + '">' + esc(b.name) + " (" + esc(b.scope) + ")</option>").join("");
      const entryListHtml = filtered.map((e) => '<div class="rp-entry-row' + (e.id === editEntryId ? " selected" : "") + '" data-eid="' + esc(e.id) + '"><input type="checkbox" data-en="' + esc(e.id) + '" ' + (e.enabled ? "checked" : "") + ' /><div style="flex:1;min-width:0"><div style="font-weight:600;font-size:13px">' + esc(e.comment || (e.keys || []).join(", ") || "Entry") + (e.constant ? " 🔵" : "") + '</div><div class="muted" style="font-size:11.5px">' + esc((e.keys || []).join(", ")) + " · " + esc(e.position) + " · order " + e.insertion_order + '</div></div></div>').join("") || '<div class="muted small">No entries yet.</div>';
      const body = [
        '<div id="rp-lb-heading"><strong>Lorebooks</strong></div>',
        '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">',
        '  <select id="rp-lb-sel" style="flex:1;min-width:160px;background:var(--bg);border:1px solid var(--border);border-radius:9px;padding:7px">' + (bookOpts || "<option value=\"\">No lorebooks</option>") + '</select>',
        '  <button type="button" class="btn sm primary" id="rp-lb-new">＋ New Book</button>',
        '  <button type="button" class="btn sm" id="rp-lb-imp">⤒ Import JSON</button>',
        (book ? '<button type="button" class="btn sm" id="rp-lb-exp">⤓ Export JSON</button><button type="button" class="btn sm danger" id="rp-lb-del">Delete Book</button>' : ""),
        '</div>',
        (book ? [
          '<div class="rp-grid-3"><label class="rp-field"><span>Book Name</span><input id="rp-lb-name" type="text" value="' + esc(book.name) + '" /></label>',
          '<label class="rp-field"><span>Scope</span><select id="rp-lb-scope"><option value="global">Global</option><option value="character">Character</option><option value="chat">This Chat</option><option value="persona">Persona</option></select></label>',
          '<label class="rp-field"><span>Token Budget</span><input id="rp-lb-bud" type="number" min="64" max="8192" value="' + esc(String(book.token_budget || 1024)) + '" /></label></div>',
          '<div id="rp-lb-entries-heading"><strong>Entries</strong></div><div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><input id="rp-lb-q" type="search" placeholder="Filter entries…" value="' + esc(entrySearch) + '" style="flex:1 1 140px;min-width:0;padding:6px 10px" /><button type="button" class="btn sm primary" id="rp-lb-adde">＋ Entry</button><button type="button" class="btn sm" id="rp-lb-bulkon">Enable All</button><button type="button" class="btn sm" id="rp-lb-bulkoff">Disable All</button></div>',
          '<div class="rp-list-box" id="rp-lb-elist">' + entryListHtml + '</div>',
          '<div style="border-top:1px solid var(--border);padding-top:10px"><strong style="font-size:13px">' + (curE ? "Edit Entry" : "New Entry") + '</strong>',
          '<div class="rp-grid-2" style="margin-top:8px"><label class="rp-field"><span>Title / Comment</span><input id="rp-e-com" type="text" value="' + esc(curE?.comment || "") + '" /></label>',
          '<label class="rp-field"><span>Primary Keys (comma-separated, /regex/ supported)</span><input id="rp-e-keys" type="text" value="' + esc((curE?.keys || []).join(", ")) + '" /></label></div>',
          '<div class="rp-grid-2" style="margin-top:8px"><label class="rp-field"><span>Secondary Keys</span><input id="rp-e-skeys" type="text" value="' + esc((curE?.secondary_keys || []).join(", ")) + '" /></label>',
          '<label class="rp-field"><span>Selective Logic</span><select id="rp-e-logic"><option value="AND_ANY">AND ANY</option><option value="AND_ALL">AND ALL</option><option value="NOT_ANY">NOT ANY</option><option value="NOT_ALL">NOT ALL</option></select></label></div>',
          '<label class="rp-field" style="margin-top:8px"><span>Content</span><textarea id="rp-e-content" rows="3">' + esc(curE?.content || "") + '</textarea></label>',
          '<div class="rp-grid-3" style="margin-top:8px">',
          '  <label class="rp-field"><span>Position</span><select id="rp-e-pos"><option value="before_char">Before Char Defs</option><option value="after_char">After Char Defs</option><option value="before_examples">Before Examples</option><option value="after_examples">After Examples</option><option value="an_top">Top of Author\'s Note</option><option value="an_bottom">Bottom of Author\'s Note</option><option value="at_depth">@Depth</option></select></label>',
          '  <label class="rp-field"><span>Order / Priority</span><input id="rp-e-ord" type="number" value="' + esc(String(curE?.insertion_order ?? 100)) + '" /></label>',
          '  <label class="rp-field"><span>Depth (if @Depth)</span><input id="rp-e-dep" type="number" min="0" max="50" value="' + esc(String(curE?.depth ?? 4)) + '" /></label>',
          '</div>',
          '<div class="rp-grid-3" style="margin-top:8px">',
          '  <label class="rp-field"><span>Inclusion Group</span><input id="rp-e-grp" type="text" value="' + esc(curE?.grp || "") + '" /></label>',
          '  <label class="rp-field"><span>Probability %</span><input id="rp-e-prob" type="number" min="0" max="100" value="' + esc(String(curE?.probability ?? 100)) + '" /></label>',
          '  <label class="rp-field"><span>Sticky / Cooldown / Delay</span><div style="display:flex;gap:4px"><input id="rp-e-st" type="number" min="0" value="' + esc(String(curE?.sticky ?? 0)) + '" title="Sticky" /><input id="rp-e-cd" type="number" min="0" value="' + esc(String(curE?.cooldown ?? 0)) + '" title="Cooldown" /><input id="rp-e-dl" type="number" min="0" value="' + esc(String(curE?.delay ?? 0)) + '" title="Delay" /></div></label>',
          '</div>',
          '<div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:8px;font-size:12.5px">',
          '  <label><input id="rp-e-const" type="checkbox" ' + (curE?.constant ? "checked" : "") + ' /> Constant</label>',
          '  <label><input id="rp-e-sel" type="checkbox" ' + (curE?.selective ? "checked" : "") + ' /> Selective</label>',
          '  <label><input id="rp-e-rx" type="checkbox" ' + (curE?.regex ? "checked" : "") + ' /> Regex</label>',
          '  <label><input id="rp-e-prev" type="checkbox" ' + (curE?.prevent_recursion ? "checked" : "") + ' /> Prevent recursion</label>',
          '  <label><input id="rp-e-drec" type="checkbox" ' + (curE?.delay_until_recursion ? "checked" : "") + ' /> Delay until recursion</label>',
          '</div>',
          '<div style="display:flex;gap:8px;margin-top:10px"><button type="button" class="btn primary sm" id="rp-e-save">' + (curE ? "Update Entry" : "Add Entry") + '</button>' + (curE ? '<button type="button" class="btn danger sm" id="rp-e-del">Delete Entry</button>' : "") + '</div>',
          '</div>',
        ].join("") : ""),
      ].join("");
      const foot = (book ? '<button type="button" class="btn" id="rp-lb-savebook">Save Book Settings</button>' : "") + '<span class="spacer"></span><button type="button" class="btn primary" id="rp-lb-done">Done</button>';
      const { close } = showModal("World Info / Lorebooks", body, foot);
      $("#rp-lb-done").addEventListener("click", close);
      $("#rp-lb-imp").addEventListener("click", () => { $("#rp-file-lore").value = ""; $("#rp-file-lore").click(); });
      $("#rp-lb-new").addEventListener("click", async () => {
        const now = new Date().toISOString();
        const { data } = await sb.from("rp_lorebooks").insert({ user_id: uid(), name: "New World Lorebook", scope: "global", created_at: now, updated_at: now }).select().single();
        if (data) { S.lorebooks.unshift(data); S.entriesByBook.set(data.id, []); activeBookId = data.id; editEntryId = null; draw(); }
      });
      if (book) {
        $("#rp-lb-sel").value = book.id;
        $("#rp-lb-scope").value = book.scope || "global";
        $("#rp-e-logic").value = curE?.selective_logic || "AND_ANY";
        $("#rp-e-pos").value = curE?.position || "before_char";
        $("#rp-lb-sel").addEventListener("change", (e) => { activeBookId = e.target.value; editEntryId = null; draw(); });
        $("#rp-lb-q").addEventListener("input", (e) => { entrySearch = e.target.value.toLowerCase(); draw(); });
        $("#rp-lb-adde").addEventListener("click", () => { editEntryId = null; draw(); });
        $("#rp-lb-exp").addEventListener("click", () => {
          const json = RP().exportLorebookJson(book, entries);
          downloadText(JSON.stringify(json, null, 2), (book.name || "lorebook") + ".json", "application/json");
        });
        $("#rp-lb-del").addEventListener("click", async () => {
          if (!(await lmwAsk("Delete lorebook \"" + book.name + "\"?"))) return;
          await sb.from("rp_lorebooks").delete().eq("id", book.id);
          S.lorebooks = S.lorebooks.filter((x) => x.id !== book.id); S.entriesByBook.delete(book.id);
          activeBookId = S.lorebooks[0]?.id || null; editEntryId = null; draw();
        });
        $("#rp-lb-savebook")?.addEventListener("click", async () => {
          const scope = $("#rp-lb-scope").value;
          const patch = { name: $("#rp-lb-name").value.trim() || "Lorebook", scope, token_budget: Number($("#rp-lb-bud").value) || 1024, character_id: scope === "character" ? S.currentCharId : null, chat_id: scope === "chat" ? S.currentChatId : null, persona_id: scope === "persona" ? activePersona()?.id : null, updated_at: new Date().toISOString() };
          await sb.from("rp_lorebooks").update(patch).eq("id", book.id);
          Object.assign(book, patch); toast("Lorebook settings saved"); draw();
        });
        const bulkToggle = async (en) => {
          for (const e of entries) e.enabled = en;
          await sb.from("rp_lorebook_entries").update({ enabled: en }).eq("lorebook_id", book.id);
          draw();
        };
        $("#rp-lb-bulkon").addEventListener("click", () => bulkToggle(true));
        $("#rp-lb-bulkoff").addEventListener("click", () => bulkToggle(false));
        $("#rp-lb-elist").querySelectorAll("[data-eid]").forEach((row) => row.addEventListener("click", async (e) => {
          const cb = e.target.closest("[data-en]");
          if (cb) { const en = byId(entries, cb.dataset.en); if (en) { en.enabled = cb.checked; await sb.from("rp_lorebook_entries").update({ enabled: en.enabled }).eq("id", en.id); } return; }
          editEntryId = row.dataset.eid; draw();
        }));
        $("#rp-e-del")?.addEventListener("click", async () => {
          await sb.from("rp_lorebook_entries").delete().eq("id", editEntryId);
          S.entriesByBook.set(book.id, entries.filter((x) => x.id !== editEntryId)); editEntryId = null; draw();
        });
        $("#rp-e-save").addEventListener("click", async () => {
          const now = new Date().toISOString();
          const payload = {
            user_id: uid(), lorebook_id: book.id, uid: curE ? curE.uid : entries.length,
            comment: $("#rp-e-com").value.trim(),
            keys: $("#rp-e-keys").value.split(",").map((x) => x.trim()).filter(Boolean),
            secondary_keys: $("#rp-e-skeys").value.split(",").map((x) => x.trim()).filter(Boolean),
            selective: $("#rp-e-sel").checked, selective_logic: $("#rp-e-logic").value, regex: $("#rp-e-rx").checked,
            constant: $("#rp-e-const").checked, enabled: curE ? curE.enabled : true,
            probability: Number($("#rp-e-prob").value) || 100, use_probability: true,
            insertion_order: Number($("#rp-e-ord").value) || 100, position: $("#rp-e-pos").value,
            depth: Number($("#rp-e-dep").value) || 4, role: "system",
            prevent_recursion: $("#rp-e-prev").checked, delay_until_recursion: $("#rp-e-drec").checked,
            grp: $("#rp-e-grp").value.trim(), sticky: Number($("#rp-e-st").value) || 0,
            cooldown: Number($("#rp-e-cd").value) || 0, delay: Number($("#rp-e-dl").value) || 0,
            content: $("#rp-e-content").value, updated_at: now,
          };
          if (curE) {
            const { data } = await sb.from("rp_lorebook_entries").update(payload).eq("id", curE.id).select().single();
            if (data) Object.assign(curE, data); toast("Entry updated");
          } else {
            payload.created_at = now;
            const { data } = await sb.from("rp_lorebook_entries").insert(payload).select().single();
            if (data) { entries.push(data); editEntryId = data.id; toast("Entry added"); }
          }
          draw();
        });
      }
    };
    draw();
  }

  async function handleLoreFileSelected(e) {
    const f = e.target.files?.[0]; if (!f || !uid()) return;
    try {
      const parsed = RP().importLorebookJson(await f.text(), f.name.replace(/\.json$/i, ""));
      const now = new Date().toISOString();
      const { data: bk, error } = await sb.from("rp_lorebooks").insert({
        user_id: uid(), name: parsed.name, description: parsed.description, scope: "global",
        scan_depth: parsed.scan_depth, token_budget: parsed.token_budget, recursive: parsed.recursive,
        created_at: now, updated_at: now,
      }).select().single();
      if (error) throw error;
      const rows = parsed.entries.map((en) => { const copy = { ...en, user_id: uid(), lorebook_id: bk.id, created_at: now, updated_at: now }; delete copy.id; return copy; });
      const { data: ins } = rows.length ? await sb.from("rp_lorebook_entries").insert(rows).select() : { data: [] };
      S.lorebooks.unshift(bk); S.entriesByBook.set(bk.id, ins || []); activeBookId = bk.id;
      toast("Imported lorebook: " + bk.name + " (" + (ins?.length || 0) + " entries)");
      openLorebookModal();
    } catch (err) { toast("Lorebook import failed: " + (err.message || err), true); }
  }

  // ---------- Story Modal: Author's Note, Rolling Summary, Chat Memory ----------
  function openStoryModal() {
    const c = currentChat(); if (!c) { toast("Open a story first.", true); return; }
    const an = c.author_note || { text: "", depth: 4, frequency: 1, role: "system" };
    const ss = c.summary_settings || { auto: true, every: 12, position: "in_system", depth: 4 };
    const notes = Array.isArray(c.memory_notes) ? c.memory_notes.slice() : [];
    const body = [
      '<strong style="font-size:13.5px">Author\'s Note</strong>',
      '<label class="rp-field"><span>Note text (supports {{char}}, {{user}} macros)</span><textarea id="rp-an-txt" rows="3">' + esc(an.text || "") + '</textarea></label>',
      '<div class="rp-grid-3">',
      '  <label class="rp-field"><span>Depth</span><input id="rp-an-dep" type="number" min="0" max="50" value="' + esc(String(an.depth ?? 4)) + '" /></label>',
      '  <label class="rp-field"><span>Frequency (every N msgs)</span><input id="rp-an-freq" type="number" min="0" max="50" value="' + esc(String(an.frequency ?? 1)) + '" /></label>',
      '  <label class="rp-field"><span>Role</span><select id="rp-an-role"><option value="system">System</option><option value="user">User</option><option value="assistant">Assistant</option></select></label>',
      '</div>',
      '<strong style="font-size:13.5px;margin-top:6px">Rolling Story Summary</strong>',
      '<label class="rp-field"><span>Summary (editable; injected into prompt)</span><textarea id="rp-sum-txt" rows="4">' + esc(c.summary || "") + '</textarea></label>',
      '<div class="rp-grid-3">',
      '  <label class="row-check" style="margin-top:22px"><input id="rp-sum-auto" type="checkbox" ' + (ss.auto !== false ? "checked" : "") + ' /> Auto-summarize</label>',
      '  <label class="rp-field"><span>Every N messages</span><input id="rp-sum-ev" type="number" min="4" max="60" value="' + esc(String(ss.every ?? 12)) + '" /></label>',
      '  <label class="rp-field"><span>Position</span><select id="rp-sum-pos"><option value="in_system">In System Prompt</option><option value="before_chat">Before Chat</option><option value="at_depth">At Depth</option></select></label>',
      '</div>',
      '<div><button type="button" class="btn sm" id="rp-sum-now">✨ Summarize Older Messages Now</button></div>',
      '<strong style="font-size:13.5px;margin-top:6px">Chat Memory Notes (/memory)</strong>',
      '<div style="display:flex;gap:6px"><input id="rp-mem-in" type="text" placeholder="Add a story memory fact…" style="flex:1" /><button type="button" class="btn sm primary" id="rp-mem-add">Add</button></div>',
      '<div id="rp-mem-list" class="rp-list-box"></div>',
    ].join("");
    const { close } = showModal("Story Settings: Author's Note & Memory", body, '<span class="spacer"></span><button type="button" class="btn" id="rp-st-cancel">Cancel</button><button type="button" class="btn primary" id="rp-st-save">Save Story Settings</button>');
    $("#rp-an-role").value = an.role || "system";
    $("#rp-sum-pos").value = ss.position || "in_system";
    const paintMem = () => {
      $("#rp-mem-list").innerHTML = notes.map((n, i) => '<div class="rp-entry-row"><span style="flex:1">' + esc(n.text || n) + '</span><button type="button" class="rp-mini-btn" data-rm="' + i + '">✕</button></div>').join("") || '<div class="muted small">No memory notes yet.</div>';
      $("#rp-mem-list").querySelectorAll("[data-rm]").forEach((b) => b.addEventListener("click", () => { notes.splice(Number(b.dataset.rm), 1); paintMem(); }));
    };
    paintMem();
    $("#rp-mem-add").addEventListener("click", () => {
      const v = $("#rp-mem-in").value.trim(); if (!v) return;
      notes.push({ id: crypto.randomUUID(), text: v }); $("#rp-mem-in").value = ""; paintMem();
    });
    $("#rp-sum-now").addEventListener("click", async () => {
      const slice = S.messages.filter((m) => !m.hidden && !m.is_system).slice(0, Math.max(1, S.messages.length - 2));
      if (!slice.length) { toast("Not enough messages to summarize yet."); return; }
      toast("Summarizing story…");
      await runRollingSummary(c, slice, slice[slice.length - 1].id);
      $("#rp-sum-txt").value = c.summary || "";
    });
    $("#rp-st-cancel").addEventListener("click", close);
    $("#rp-st-save").addEventListener("click", async () => {
      await patchChat(c.id, {
        author_note: { text: $("#rp-an-txt").value, depth: Number($("#rp-an-dep").value) || 0, frequency: Number($("#rp-an-freq").value) || 0, role: $("#rp-an-role").value },
        summary: $("#rp-sum-txt").value,
        summary_settings: { auto: $("#rp-sum-auto").checked, every: Number($("#rp-sum-ev").value) || 12, position: $("#rp-sum-pos").value, depth: 4 },
        memory_notes: notes,
      });
      toast("Story settings saved"); close();
    });
  }

  // ---------- Prompt Templates & Sampler Presets Modal ----------
  function openPromptModal() {
    const c = currentChat(); if (!c) { toast("Open a story first.", true); return; }
    const smp = getSamplerConfig(c);
    const tplOpts = Object.values(RP().TEMPLATE_PRESETS).map((t) => '<option value="' + esc(t.id) + '">' + esc(t.name) + '</option>').join("");
    const smpOpts = Object.values(RP().SAMPLER_PRESETS).map((p) => '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>').join("");
    const body = [
      '<div class="rp-grid-2">',
      '  <label class="rp-field"><span>Context / Instruct Template</span><select id="rp-pr-tpl">' + tplOpts + '</select></label>',
      '  <label class="rp-field"><span>Sampler Preset</span><select id="rp-pr-smp">' + smpOpts + '</select></label>',
      '</div>',
      '<div class="rp-grid-3">',
      '  <label class="rp-field"><span>Temperature</span><input id="rp-s-temp" type="number" min="0" max="2.5" step="0.05" value="' + esc(String(smp.temperature)) + '" /></label>',
      '  <label class="rp-field"><span>Top-P</span><input id="rp-s-topp" type="number" min="0" max="1" step="0.02" value="' + esc(String(smp.top_p)) + '" /></label>',
      '  <label class="rp-field"><span>Top-K</span><input id="rp-s-topk" type="number" min="0" max="200" step="1" value="' + esc(String(smp.top_k)) + '" /></label>',
      '</div>',
      '<div class="rp-grid-3">',
      '  <label class="rp-field"><span>Min-P</span><input id="rp-s-minp" type="number" min="0" max="1" step="0.01" value="' + esc(String(smp.min_p)) + '" /></label>',
      '  <label class="rp-field"><span>Repetition Penalty</span><input id="rp-s-rep" type="number" min="0.8" max="2" step="0.02" value="' + esc(String(smp.repeat_penalty)) + '" /></label>',
      '  <label class="rp-field"><span>Max Tokens</span><input id="rp-s-max" type="number" min="32" max="8192" step="32" value="' + esc(String(smp.max_tokens)) + '" /></label>',
      '</div>',
      '<div class="rp-grid-2">',
      '  <label class="rp-field"><span>Stop Strings (comma-separated)</span><input id="rp-s-stop" type="text" value="' + esc((smp.stop || []).join(", ")) + '" /></label>',
      '  <label class="rp-field"><span>Seed (-1 = random)</span><input id="rp-s-seed" type="number" value="' + esc(String(smp.seed ?? -1)) + '" /></label>',
      '</div>',
    ].join("");
    const { close } = showModal("Prompting & Sampler Settings", body, '<span class="spacer"></span><button type="button" class="btn" id="rp-pr-cancel">Cancel</button><button type="button" class="btn primary" id="rp-pr-save">Save</button>');
    $("#rp-pr-tpl").value = c.template_preset || "chat_completion";
    $("#rp-pr-smp").value = c.sampler_preset || "default";
    $("#rp-pr-smp").addEventListener("change", () => {
      const p = RP().SAMPLER_PRESETS[$("#rp-pr-smp").value]; if (!p) return;
      $("#rp-s-temp").value = p.temperature; $("#rp-s-topp").value = p.top_p; $("#rp-s-topk").value = p.top_k;
      $("#rp-s-minp").value = p.min_p; $("#rp-s-rep").value = p.repeat_penalty; $("#rp-s-max").value = p.max_tokens; $("#rp-s-seed").value = p.seed;
    });
    $("#rp-pr-cancel").addEventListener("click", close);
    $("#rp-pr-save").addEventListener("click", async () => {
      const ov = {
        temperature: Number($("#rp-s-temp").value), top_p: Number($("#rp-s-topp").value), top_k: Number($("#rp-s-topk").value),
        min_p: Number($("#rp-s-minp").value), repeat_penalty: Number($("#rp-s-rep").value), max_tokens: Number($("#rp-s-max").value),
        stop: $("#rp-s-stop").value.split(",").map((x) => x.trim()).filter(Boolean), seed: Number($("#rp-s-seed").value),
      };
      await patchChat(c.id, { template_preset: $("#rp-pr-tpl").value, sampler_preset: $("#rp-pr-smp").value, sampler_override: ov });
      toast("Prompt & sampler settings saved"); close();
    });
  }

  // ---------- Live Prompt & Lorebook Inspector Modal ----------
  // ---------- Naturalness Settings & Relationships Drawer (v2.6.0) ----------
  function openNaturalModal(initialTab = "settings") {
    const c = currentChat();
    if (!c) { toast("Open a Roleplay chat first.", true); return; }
    const grp = currentGroup();
    const nat = getNaturalSettings(c, grp);
    const presentSet = grp ? getPresentIds(grp, c) : new Set();
    const members = grp ? (grp.members || []).map((m) => byId(S.characters, m.character_id)).filter(Boolean) : (currentChar() ? [currentChar()] : []);
    // v2.11.1: show relationships derived from each character's current opinions, even before the next story update saves them.
    const persona = activePersona();
    const userName = persona?.name || "User";
    let rels = RP().syncRelationshipsFromOpinions(getRelationships(c), getStoryState(c), members, { userName }).relationships.map((r) => ({ ...r }));
    const chk = (id, label, on, hint = "") =>
      '<label class="rp-chk-row"><input type="checkbox" id="' + id + '" ' + (on ? "checked" : "") + ' /><span><strong>' + esc(label) + '</strong>' + (hint ? '<small class="muted"> — ' + esc(hint) + '</small>' : "") + '</span></label>';
    const presenceChips = grp ? members.map((m) =>
      '<label class="rp-chk-row"><input type="checkbox" class="rp-nat-pres" data-id="' + esc(m.id) + '" ' + (presentSet.has(m.id) ? "checked" : "") + ' /><span>' + esc(m.name) + '</span></label>'
    ).join("") : '<div class="muted" style="font-size:12px">Scene presence applies to group chats.</div>';
    const body = [
      '<div class="rp-tabs" style="margin-bottom:8px">',
      '  <button type="button" class="rp-tab' + (initialTab === "settings" ? " on" : "") + '" data-ntab="settings">✨ Naturalness</button>',
      '  <button type="button" class="rp-tab' + (initialTab === "relationships" ? " on" : "") + '" data-ntab="relationships">💞 Relationships (' + rels.length + ')</button>',
      '</div>',
      '<div id="rp-nat-pane-settings"' + (initialTab === "settings" ? "" : " hidden") + '>',
      '  <div class="rp-nat-sec"><h4>1. Model-Chosen Speaker</h4>',
      chk("rp-nat-smart", "Natural (smart) speaker", nat.smartSpeaker, "cheap LM call picks who would naturally respond"),
      '  </div>',
      '  <div class="rp-nat-sec"><h4>2. Multiple or No Replies</h4>',
      chk("rp-nat-multi", "Allow chained multi-speaker replies", nat.multiReply, "later speakers see earlier replies"),
      '    <div class="rp-grid2" style="margin-top:6px"><label>Max chained replies (1–5)<input id="rp-nat-maxchain" type="number" min="1" max="5" value="' + nat.maxChainReplies + '" /></label><div></div></div>',
      chk("rp-nat-noreply", "Allow no reply when natural", nat.allowNoReply, "e.g. pure narration with nobody addressed"),
      chk("rp-nat-forceq", "Never leave direct questions unanswered", nat.forceReplyOnQuestion, "forces at least 1 speaker on questions"),
      '  </div>',
      '  <div class="rp-nat-sec"><h4>7. Conversation Flow</h4>',
      chk("rp-nat-fu", "Characters keep talking after a reply", nat.followUps, "after each group reply, others may respond; repeats until the conversation winds down"),
      '    <label class="rp-flow-label">Conversation flow <output id="rp-nat-flow-out">' + nat.followUpFlow + '</output><input id="rp-nat-flow" aria-describedby="rp-hint-natFlow" type="range" min="0" max="100" step="5" value="' + nat.followUpFlow + '" /></label>',
      '    <div class="rp-flow-ends"><span>Wind down sooner</span><span>Keep talking longer</span></div>' + edHint("natFlow"),
      '    <details class="rp-flow-adv"><summary>Advanced</summary>',
      '    <div class="rp-grid2" style="margin-top:6px"><label>' + edTitle("natFuBase", "Base chance") + '<input id="rp-nat-fubase" type="number" min="0" max="1" step="0.05" value="' + nat.followUpBaseChance + '"' + edAria("natFuBase") + ' /></label><label>' + edTitle("natFuDecay", "Decay per earlier reply") + '<input id="rp-nat-fudecay" type="number" min="0.1" max="1" step="0.05" value="' + nat.followUpDecay + '"' + edAria("natFuDecay") + ' /></label></div>',
      '    <div class="rp-grid2" style="margin-top:6px"><label>' + edTitle("natFuBoost", "Addressed boost") + '<input id="rp-nat-fuboost" type="number" min="0" max="1" step="0.05" value="' + nat.followUpAddressedBoost + '"' + edAria("natFuBoost") + ' /></label><label>' + edTitle("natFuCap", "Max replies per turn") + '<input id="rp-nat-fucap" type="number" min="1" max="30" value="' + nat.followUpMaxChain + '"' + edAria("natFuCap") + ' /></label></div>',
      chk("rp-nat-fuqueue", "Queued message interrupts the conversation", nat.followUpQueueInterrupts, "your queued message goes next once the current reply finishes"),
      '    </details>',
      '  </div>',
      '  <div class="rp-nat-sec"><h4>3. Scene Presence</h4>',
      chk("rp-nat-pres-on", "Track who is present in the scene", nat.scenePresence, "absent characters stay quiet"),
      chk("rp-nat-pres-auto", "Auto-detect enter / leave events", nat.autoDetectPresence, "speaker chooser updates presence from story"),
      chk("rp-nat-pres-join", "Exclude absent cards in Join mode", nat.excludeAbsentInJoin),
      '    <div class="rp-nat-pres-list">' + presenceChips + '</div>',
      '  </div>',
      '  <div class="rp-nat-sec"><h4>4. Per-Character Knowledge</h4>',
      chk("rp-nat-know", "Filter unwitnessed messages per character", nat.perCharKnowledge, "characters only know what they saw"),
      chk("rp-nat-gap", "Show (you weren\'t present) gap markers", nat.witnessGapMarker),
      chk("rp-nat-thoughts", "Private thoughts (<thought>…</thought>)", nat.privateThoughts, "shown collapsed to you, hidden from other characters"),
      chk("rp-nat-rels", "Inject relationship notes into prompts", nat.relationships),
      '    <div class="rp-grid2" style="margin-top:6px">' + chk("rp-nat-relsug", "Auto-suggest relationship updates", nat.autoSuggestRelationships) + '<label>Every N messages<input id="rp-nat-relevery" type="number" min="3" max="50" value="' + nat.relSuggestEvery + '" /></label></div>',
      '  </div>',
      '  <div class="rp-nat-sec"><h4>5. Cleaner Replies</h4>',
      chk("rp-nat-clean", "Enable cleaner replies", nat.cleanerReplies),
      chk("rp-nat-stop", "Stop before writing user / other character lines", nat.stopAtOtherSpeakers),
      chk("rp-nat-trim", "Trim incomplete trailing sentences", nat.trimIncomplete),
      chk("rp-nat-strip", "Strip leading Name: prefix", nat.stripLeadingName),
      chk("rp-nat-dedup", "De-duplicate repeated phrases", nat.dedupPhrases, "retries once if n-grams repeat"),
      chk("rp-nat-identity", "Regenerate replies written as another character", nat.identityCheck !== false, "retries once if a reply is narrated as someone else"),
      chk("rp-nat-len", "Vary reply length by personality & talkativeness", nat.varyLengthByPersonality),
      '  </div>',
      '  <div class="rp-nat-sec"><h4>6. Typing & Pacing</h4>',
      chk("rp-nat-pace", "Show typing indicator & group reply delays", nat.typingAndPacing),
      '    <div class="rp-grid2" style="margin-top:6px"><label>Min delay (ms)<input id="rp-nat-pmin" type="number" min="0" max="15000" step="100" value="' + nat.pacingMinMs + '" /></label><label>Max delay (ms)<input id="rp-nat-pmax" type="number" min="0" max="20000" step="100" value="' + nat.pacingMaxMs + '" /></label></div>',
      chk("rp-nat-p1on1", "Apply pacing delay in 1:1 chats too", nat.pacingInOneOnOne, "off by default"),
      '  </div>',
      '  <div class="rp-nat-sec"><h4>8. Separate Character Chats</h4>',
      chk("rp-nat-sepchats", "Separate character chats (per-character private logs)", nat.separateChats, "stronger isolation; slower first token when swapping"),
      chk("rp-nat-seprevise", "Draft & revise pass before posting", nat.separateChatsDraftRevise, "extra self-review turn; off by default"),
      '    <div class="rp-grid2" style="margin-top:6px"><label>Private summary budget (tokens)<input id="rp-nat-sepbudget" type="number" min="600" max="12000" step="200" value="' + nat.separateChatsSummaryBudget + '" /></label></div>',
      '  </div>',
      '</div>',
      '<div id="rp-nat-pane-relationships"' + (initialTab === "relationships" ? "" : " hidden") + '>',
      '  <div class="row-btns" style="margin-bottom:8px"><button type="button" class="btn" id="rp-rel-add">＋ Add Note</button><button type="button" class="btn" id="rp-rel-suggest">✨ Suggest from Chat</button></div>',
      '  <div id="rp-rel-status" class="muted" role="status" aria-live="polite" style="font-size:12px;margin-bottom:6px"></div>',
      '  <div id="rp-rel-list" class="rp-list-box" style="max-height:340px"></div>',
      '</div>',
    ].join("");
    const { close } = showModal("Natural Conversation Settings", body, '<span class="spacer"></span><button type="button" class="btn" id="rp-nat-cancel">Cancel</button><button type="button" class="btn primary" id="rp-nat-save">Save</button>');
    const fromOpts = members.map((m) => '<option value="' + esc(m.id) + '">' + esc(m.name) + '</option>').join("");
    const toOpts = '<option value="user">' + esc(userName) + ' (User)</option>' + fromOpts;
    function renderRels() {
      const box = $("#rp-rel-list"); if (!box) return;
      if (!rels.length) {
        box.innerHTML = '<div class="muted" style="padding:10px;font-size:12px">No relationship notes yet. Add one (e.g. Bram → Rowan: dislikes, -40) so each character remembers how they feel about others.</div>';
        return;
      }
      box.innerHTML = rels.map((r, i) =>
        '<div class="rp-rel-row" data-idx="' + i + '">' +
        '  <div class="rp-grid2"><label>Character<select class="r-from">' + fromOpts + '</select></label><label>Feels about<select class="r-to">' + toOpts + '</select></label></div>' +
        '  <div class="rp-grid2"><label>Label<input class="r-label" value="' + esc(r.label || "") + '" placeholder="trusts, dislikes, rival…" /></label><label>Affinity (-100..100)<input class="r-aff" type="number" min="-100" max="100" value="' + (Number.isFinite(Number(r.affinity)) ? Number(r.affinity) : 0) + '" /></label></div>' +
        '  <label>Note<input class="r-note" value="' + esc(r.note || "") + '" placeholder="Suspects Rowan hid the key…" /></label>' +
        '  <div style="text-align:right;margin-top:4px"><button type="button" class="rp-act r-del">Remove</button></div>' +
        '</div>'
      ).join("");
      box.querySelectorAll(".rp-rel-row").forEach((row) => {
        const i = Number(row.dataset.idx);
        row.querySelector(".r-from").value = rels[i].from_id || members[0]?.id || "";
        row.querySelector(".r-to").value = rels[i].to_id || "user";
        row.querySelector(".r-from").addEventListener("change", (e) => { rels[i].from_id = e.target.value; });
        row.querySelector(".r-to").addEventListener("change", (e) => { rels[i].to_id = e.target.value; });
        row.querySelector(".r-label").addEventListener("input", (e) => { rels[i].label = e.target.value; rels[i].source = "manual"; });
        row.querySelector(".r-aff").addEventListener("input", (e) => { rels[i].affinity = Number(e.target.value) || 0; rels[i].source = "manual"; });
        row.querySelector(".r-note").addEventListener("input", (e) => { rels[i].note = e.target.value; rels[i].source = "manual"; });
        row.querySelector(".r-del").addEventListener("click", () => { rels.splice(i, 1); renderRels(); });
      });
    }
    renderRels();
    document.querySelectorAll("[data-ntab]").forEach((t) => t.addEventListener("click", () => {
      document.querySelectorAll("[data-ntab]").forEach((x) => x.classList.toggle("on", x === t));
      const which = t.dataset.ntab;
      $("#rp-nat-pane-settings").hidden = which !== "settings";
      $("#rp-nat-pane-relationships").hidden = which !== "relationships";
    }));
    $("#rp-rel-add").addEventListener("click", () => {
      rels.push({ from_id: members[0]?.id || "", to_id: members[1]?.id || "user", label: "", affinity: 0, note: "" });
      renderRels();
    });
    $("#rp-rel-suggest").addEventListener("click", async () => {
      const status = $("#rp-rel-status");
      const setStatus = (text, isErr = false) => { if (status) { status.textContent = text; status.style.color = isErr ? "var(--red)" : ""; } };
      const model = state.model || c.model;
      if (!model || !baseUrl()) { setStatus("Connect your rig and pick a model first.", true); return; }
      if (!S.messages.length) { setStatus("There are no chat messages to analyze yet."); return; }
      const btn = $("#rp-rel-suggest");
      btn.disabled = true; btn.textContent = "Analyzing…";
      setStatus("Reading the recent chat for relationship changes…");
      try {
        const prompt = RP().buildRelationshipSuggestPrompt({ groupMembers: members, messages: S.messages, relationships: rels, persona });
        const raw = await callSimpleLm(bgModelFor(c, model), prompt.messages, { maxTokens: 1100, temperature: 0.2, noThink: true, timeoutMs: 120000 });
        const sugg = RP().parseRelationshipSuggestions(raw, members, userName);
        if (!String(raw || "").trim()) { setStatus("The model returned no answer. Try again in a moment.", true); }
        else if (!sugg.length) { setStatus("No relationship changes found in the recent chat."); }
        else {
          for (const s of sugg) {
            const existing = rels.find((r) => r.from_id === s.from_id && r.to_id === s.to_id);
            if (existing) Object.assign(existing, s, { source: "manual" });
            else rels.push({ ...s, source: "manual" });
          }
          renderRels();
          setStatus("Added " + sugg.length + " relationship suggestion(s). Review them, then press Save.");
        }
      } catch (e) { setStatus("Suggestion failed: " + (e?.name === "AbortError" ? "timed out" : (e.message || e)), true); }
      finally { btn.disabled = false; btn.textContent = "✨ Suggest from Chat"; }
    });
    $("#rp-nat-cancel").addEventListener("click", close);
    $("#rp-nat-flow")?.addEventListener("input", (e) => {
      const k = RP().followUpFlowToKnobs(e.target.value);
      $("#rp-nat-flow-out").textContent = String(k.followUpFlow);
      $("#rp-nat-fubase").value = String(k.followUpBaseChance);
      $("#rp-nat-fudecay").value = String(k.followUpDecay);
      $("#rp-nat-fucap").value = String(k.followUpMaxChain);
    });
    $("#rp-nat-save").addEventListener("click", async () => {
      const nextSettings = RP().normalizeNaturalSettings({
        smartSpeaker: $("#rp-nat-smart").checked,
        multiReply: $("#rp-nat-multi").checked,
        maxChainReplies: Number($("#rp-nat-maxchain").value) || 3,
        allowNoReply: $("#rp-nat-noreply").checked,
        forceReplyOnQuestion: $("#rp-nat-forceq").checked,
        scenePresence: $("#rp-nat-pres-on").checked,
        autoDetectPresence: $("#rp-nat-pres-auto").checked,
        excludeAbsentInJoin: $("#rp-nat-pres-join").checked,
        perCharKnowledge: $("#rp-nat-know").checked,
        witnessGapMarker: $("#rp-nat-gap").checked,
        privateThoughts: $("#rp-nat-thoughts").checked,
        relationships: $("#rp-nat-rels").checked,
        autoSuggestRelationships: $("#rp-nat-relsug").checked,
        relSuggestEvery: Number($("#rp-nat-relevery").value) || 10,
        cleanerReplies: $("#rp-nat-clean").checked,
        stopAtOtherSpeakers: $("#rp-nat-stop").checked,
        trimIncomplete: $("#rp-nat-trim").checked,
        stripLeadingName: $("#rp-nat-strip").checked,
        dedupPhrases: $("#rp-nat-dedup").checked,
        identityCheck: $("#rp-nat-identity").checked,
        varyLengthByPersonality: $("#rp-nat-len").checked,
        typingAndPacing: $("#rp-nat-pace").checked,
        pacingMinMs: Number($("#rp-nat-pmin").value),
        pacingMaxMs: Number($("#rp-nat-pmax").value),
        pacingInOneOnOne: $("#rp-nat-p1on1").checked,
        followUps: $("#rp-nat-fu").checked,
        followUpFlow: Number($("#rp-nat-flow").value),
        followUpBaseChance: Number($("#rp-nat-fubase").value),
        followUpDecay: Number($("#rp-nat-fudecay").value),
        followUpAddressedBoost: Number($("#rp-nat-fuboost").value),
        followUpMaxChain: Number($("#rp-nat-fucap").value),
        followUpQueueInterrupts: $("#rp-nat-fuqueue").checked,
        separateChats: $("#rp-nat-sepchats").checked,
        separateChatsDraftRevise: $("#rp-nat-seprevise").checked,
        separateChatsSummaryBudget: Number($("#rp-nat-sepbudget").value) || 2400,
      });
      const patch = { settings: nextSettings, relationships: rels.filter((r) => r.from_id && r.to_id) };
      if (grp) {
        const checkedIds = [...document.querySelectorAll(".rp-nat-pres")].filter((el) => el.checked).map((el) => el.dataset.id);
        patch.present_ids = checkedIds;
        try { await sb.from("rp_groups").update({ natural_settings: nextSettings, updated_at: new Date().toISOString() }).eq("id", grp.id); } catch {}
        grp.natural_settings = nextSettings;
      }
      await saveNaturalState(c.id, patch);
      // v2.11.1: relationships the user edited or accepted become that character's opinion too.
      try {
        const manual = patch.relationships.filter((r) => r.source !== "auto");
        const ops = RP().opinionsFromRelationships(manual, members, { userName });
        if (Object.keys(ops).length) {
          const st = getStoryState(c);
          for (const [cid, m] of Object.entries(ops)) {
            const sp = RP().ensureCharacterSpace(st, cid, members.find((x) => x.id === cid));
            sp.inner.opinions = { ...(sp.inner.opinions || {}), ...m };
            st.spaces[cid] = sp;
          }
          await patchChat(c.id, { story_state: st });
          c.story_state = st;
        }
      } catch {}
      if (nextSettings.separateChats && grp) await seedPrivateChatsForCurrentChat(c, grp);
      close();
      renderBar();
      toast("Natural conversation settings saved");
    });
  }

  // ---------- Author-View Private Character Chat Viewer (v2.9.0) ----------
  function renderPrivateChatViewerBody(charId) {
    const box = $("#rp-priv-entries");
    const sumBox = $("#rp-priv-summary-wrap");
    if (!box) return;
    const c = currentChat();
    const ch = byId(S.characters, charId);
    const slot = S.privateChats.get(charId) || { meta: { summary: "", summary_up_to_seq: -1 }, entries: [] };
    if (sumBox) {
      sumBox.innerHTML = slot.meta?.summary
        ? '<div class="rp-priv-summary"><strong>📜 Rolling Private Summary</strong>' + (slot.meta.summary_up_to_seq >= 0 ? ' <span class="rp-tag">up to #' + (Number(slot.meta.summary_up_to_seq) + 1) + '</span>' : "") + '<div style="margin-top:4px">' + esc(slot.meta.summary) + '</div></div>'
        : "";
    }
    if (!slot.entries.length) {
      box.innerHTML = '<div class="muted" style="padding:12px;font-size:12px">No private log entries for ' + esc(ch?.name || "this character") + ' yet.' + (S.messages.length ? ' <button type="button" class="btn sm" id="rp-priv-seed-now" style="margin-left:6px">Seed from main chat</button>' : "") + '</div>';
      $("#rp-priv-seed-now")?.addEventListener("click", async () => {
        await seedPrivateChatsForCurrentChat(c, currentGroup());
        renderPrivateChatViewerBody(charId);
      });
      return;
    }
    box.innerHTML = slot.entries.map((e) => {
      if (e.kind === "note") {
        return '<div class="rp-priv-entry note"><span class="rp-tag">Gap</span> ' + esc(e.content) + '</div>';
      }
      if (e.kind === "perception") {
        const isW = !!(e.extra && e.extra.whisper);
        return '<div class="rp-priv-entry perception' + (isW ? " whisper" : "") + '">' +
          '<div class="rp-priv-entry-head"><span class="rp-tag' + (isW ? " warn" : "") + '">' + (isW ? "🤫 Whisper" : "👁 Witnessed") + '</span><span class="muted">#' + (Number(e.seq) + 1) + '</span></div>' +
          '<div class="rp-priv-entry-text">' + esc(e.content) + '</div>' +
          '</div>';
      }
      const drafts = Array.isArray(e.drafts) ? e.drafts : [];
      const mems = Array.isArray(e.recalled_memories) ? e.recalled_memories : [];
      return '<div class="rp-priv-entry turn">' +
        '<div class="rp-priv-entry-head"><span class="rp-tag ok">💬 ' + esc(ch?.name || e.speaker_name || "Character") + '\'s Private Turn</span><span class="muted">#' + (Number(e.seq) + 1) + '</span></div>' +
        (mems.length ? '<div class="rp-priv-mems"><strong>Recalled memories:</strong> ' + mems.map((m) => '<span class="rp-tag">' + esc(String(m).slice(0, 90)) + '</span>').join(" ") + '</div>' : "") +
        (e.thought ? '<div class="rp-priv-thought"><strong>💭 Private reasoning</strong><div>' + esc(e.thought) + '</div></div>' : "") +
        (drafts.length ? drafts.map((d) => '<div class="rp-priv-draft"><strong>📝 Discarded draft' + (d.reason ? " (" + esc(d.reason) + ")" : "") + '</strong><div>' + esc(d.text || "") + '</div></div>').join("") : "") +
        '<div class="rp-priv-reply"><strong>Posted to main chat</strong><div>' + esc(e.content) + '</div></div>' +
        '</div>';
    }).join("");
    box.scrollTop = box.scrollHeight;
  }

  function openPrivateChatModal(selectedCharId = null) {
    const c = currentChat(); if (!c) { toast("Open a Roleplay chat first.", true); return; }
    if (isLocked()) { toast("Unlock Privacy Lock first.", true); return; }
    if (getViewMode(c) === "character") { toast("Switch to Author view to read characters' private chats.", true); return; }
    const grp = currentGroup();
    const members = grp ? (grp.members || []).map((m) => byId(S.characters, m.character_id)).filter(Boolean) : [];
    const target = (selectedCharId && byId(S.characters, selectedCharId)) || members[0];
    if (!target) { toast("No character found.", true); return; }
    S.openPrivateCharId = target.id;
    const tabsHtml = members.map((m) =>
      '<button type="button" class="rp-priv-tab' + (m.id === target.id ? " active" : "") + '" data-switch-priv="' + esc(m.id) + '">' + esc(m.name) + '</button>'
    ).join("");
    const body = [
      '<div class="rp-priv-modal-tabs" role="tablist">' + tabsHtml + '</div>',
      '<div class="muted" style="font-size:12px;margin-bottom:8px">Read-only private chat for <strong>' + esc(target.name) + '</strong>. Only events ' + esc(target.name) + ' witnessed, their private reasoning, discarded drafts, and posted replies appear here.</div>',
      '<div id="rp-priv-summary-wrap"></div>',
      '<div id="rp-priv-entries" class="rp-priv-entries"></div>',
    ].join("");
    const { close } = showModal("🔒 Private Chat — " + target.name, body, '<button type="button" class="btn" id="rp-priv-inspect">🔍 Inspect Prompt</button><span class="spacer"></span><button type="button" class="btn primary" id="rp-priv-close">Close</button>');
    const doneClose = () => { S.openPrivateCharId = null; close(); };
    $("#rp-priv-close").addEventListener("click", doneClose);
    $("#rp-priv-inspect").addEventListener("click", () => { doneClose(); openInspectorModal(target.id); });
    document.querySelectorAll("[data-switch-priv]").forEach((b) => b.addEventListener("click", () => {
      const nextId = b.dataset.switchPriv;
      doneClose();
      openPrivateChatModal(nextId);
    }));
    renderPrivateChatViewerBody(target.id);
  }

  // ---------- Prompt, Speaker Decision & Lorebook Inspector ----------
  function openInspectorModal(selectedCharId = null) {
    const c = currentChat(); if (!c) { toast("Open a Roleplay chat first.", true); return; }
    const grp = currentGroup();
    const members = grp ? (grp.members || []).map((m) => byId(S.characters, m.character_id)).filter(Boolean) : [];
    const targetChar = (typeof selectedCharId === "string" && byId(S.characters, selectedCharId))
      || (S.lastPrompt?.naturalMeta?.speakerId && byId(S.characters, S.lastPrompt.naturalMeta.speakerId))
      || currentChar() || members[0] || S.characters[0];
    if (!targetChar) { toast("No character selected.", true); return; }
    const { built } = buildPromptForSpeaker(targetChar, { mode: "normal", skipSaveLast: true });
    const wi = built.lorebookResult;
    const nm = built.naturalMeta || {};
    const dec = S.lastDecision || getNaturalState(c).last_decision || null;
    const charPicker = members.length > 1
      ? '<label style="margin-bottom:6px">Inspect filtered context as character<select id="rp-insp-char">' +
        members.map((m) => '<option value="' + esc(m.id) + '"' + (m.id === targetChar.id ? " selected" : "") + '>' + esc(m.name) + '</option>').join("") +
        '</select></label>'
      : "";
    const fu = S.lastFollowUp || getNaturalState(c).last_followup || null;
    const fuHtml = fu ? [
      '<div class="rp-insp-dec rp-insp-followup">',
      '  <div class="rp-insp-dec-head"><strong>Follow-up Round' + (fu.roundIndex ? " " + fu.roundIndex : "") + '</strong> <span class="rp-tag">' + esc(fu.source === "model" ? "model momentum" : "rules") + '</span>' + (fu.capHit ? ' <span class="rp-tag warn">cap reached</span>' : "") + (fu.interrupted ? ' <span class="rp-tag warn">queued message</span>' : "") + '</div>',
      '  <div style="font-size:12px;margin-top:4px"><strong>Momentum:</strong> ' + (fu.momentum != null ? Number(fu.momentum).toFixed(2) : "—") + (fu.signal ? ' <span class="rp-tag">' + esc(fu.signal) + '</span>' : "") + (fu.repetitive ? ' <span class="rp-tag warn">repetitive</span>' : "") + '</div>',
      (fu.momentumReason ? '  <div style="font-size:12px" class="muted"><strong>Why:</strong> ' + esc(fu.momentumReason) + '</div>' : ""),
      '  <div style="font-size:12px"><strong>Result:</strong> ' + esc(fu.continue ? (fu.speakerName + " responds") : "conversation ends") + (fu.reason ? ' <span class="muted">— ' + esc(fu.reason) + '</span>' : "") + '</div>',
      (Array.isArray(fu.round) && fu.round.length ? '  <table class="rp-fu-table"><thead><tr><th>Character</th><th>Stake</th><th>Reason</th><th>Chance</th><th>Roll</th><th>Decision</th></tr></thead><tbody>' + fu.round.map((r) => '<tr><td>' + esc(r.name) + (r.addressed ? " (addressed)" : "") + (r.timesResponded ? ' <span class="muted">×' + r.timesResponded + ' before</span>' : "") + '</td><td><span class="rp-tag' + ((r.stake === "high" || r.stake === "medium") ? " ok" : "") + '">' + esc(r.stake || "none") + '</span></td><td>' + esc(r.stakeReason || "—") + '</td><td>' + Math.round((r.probability || 0) * 100) + '%</td><td>' + (r.roll == null ? "—" : Number(r.roll).toFixed(2)) + '</td><td>' + esc(r.decision || "") + '</td></tr>').join("") + '</tbody></table>' : ""),
      (Array.isArray(fu.log) && fu.log.length > 1 ? '  <details style="margin-top:4px"><summary style="font-size:11px;cursor:pointer" class="muted">Earlier follow-up rounds</summary>' + fu.log.map((l) => '<div style="font-size:11px">#' + l.roundIndex + " " + esc(l.continue ? l.speakerName : "end") + " · momentum " + esc(String(l.momentum ?? "")) + " · " + esc(l.reason || "") + '</div>').join("") + '</details>' : ""),
      '</div>',
    ].join("") : "";
    const decHtml = dec ? [
      '<div class="rp-insp-dec">',
      '  <div class="rp-insp-dec-head"><strong>Speaker Decision</strong>' +
        ' <span class="rp-tag">' + esc(dec.mode || "smart") + '</span>' +
        (dec.fallback ? ' <span class="rp-tag warn">fallback</span>' : "") +
        '</div>',
      '  <div style="font-size:12px;margin-top:4px"><strong>Chosen:</strong> ' + esc((dec.speakerNames && dec.speakerNames.length) ? dec.speakerNames.join(" → ") : "(no reply)") + '</div>',
      (dec.reason ? '  <div style="font-size:12px" class="muted"><strong>Reason:</strong> ' + esc(dec.reason) + '</div>' : ""),
      (dec.events && dec.events.length ? '  <div style="font-size:12px"><strong>Presence events:</strong> ' + esc(dec.events.map((e) => e.charName + " (" + e.action + ")").join(", ")) + '</div>' : ""),
      (dec.raw ? '  <details style="margin-top:4px"><summary style="font-size:11px;cursor:pointer" class="muted">Raw decision output</summary><pre class="rp-pre" style="max-height:110px">' + esc(dec.raw) + '</pre></details>' : ""),
      '</div>',
    ].join("") : "";
    const actHtml = wi.activated.length
      ? wi.activated.map((a) => '<div class="rp-list-item"><div><strong>' + esc(a.entry.comment || "(untitled)") + '</strong> <span class="rp-tag ok">' + esc(a.reason) + '</span> <span class="rp-tag">' + esc(a.entry.position) + '</span><div class="muted" style="font-size:11px">' + esc(a.bookName) + ' · ' + a.tokens + ' tok' + (a.matchedKeys?.length ? (' · matched: ' + esc(a.matchedKeys.join(", "))) : "") + '</div></div></div>').join("")
      : '<div class="muted" style="padding:8px;font-size:12px">No lorebook entries triggered on this turn.</div>';
    const skippedCount = wi.skippedBudget.length + wi.skippedGroup.length + wi.skippedCooldown.length + wi.skippedDelay.length + wi.skippedProb.length;
    const body = [
      charPicker,
      decHtml,
      fuHtml,
      '<div class="rp-insp-stats">',
      (built.privateChatMeta?.isolated ? '  <span class="rp-tag ok" id="rp-insp-priv-tag">🔒 Private Chat: ' + esc(built.privateChatMeta.characterName) + ' (' + built.privateChatMeta.entryCount + ' entries' + (built.privateChatMeta.summaryUsed ? ' · summarized' : '') + ')</span>' : ""),
      '  <span class="rp-tag">Tokens: ' + built.promptTokens + " / " + built.maxContext + '</span>',
      '  <span class="rp-tag ok">Lorebook: ' + wi.activated.length + " active (" + wi.totalTokens + ' tok)</span>',
      (nm.witnessFilteredCount ? '<span class="rp-tag warn">Unwitnessed hidden: ' + nm.witnessFilteredCount + '</span>' : ""),
      (nm.thoughtsHiddenCount ? '<span class="rp-tag ok">Private thoughts hidden: ' + nm.thoughtsHiddenCount + '</span>' : ""),
      (nm.relationshipsCount ? '<span class="rp-tag ok">Relationships: ' + nm.relationshipsCount + '</span>' : ""),
      (built.trimmedCount ? '<span class="rp-tag warn">Trimmed: ' + built.trimmedCount + ' old msgs</span>' : ""),
      (built.pinnedKept ? '<span class="rp-tag ok">Pinned kept: ' + built.pinnedKept + '</span>' : ""),
      (skippedCount ? '<span class="rp-tag">Skipped WI: ' + skippedCount + '</span>' : ""),
      '</div>',
      (wi.activated.length ? '<details class="rp-wi-why" style="flex-basis:100%;font-size:11px;margin-top:4px"><summary style="cursor:pointer" class="muted">Why lorebook entries fired</summary>' + wi.activated.map((x) => '<div class="muted">' + esc(x.entry.comment || "(untitled)") + ' — ' + esc(loreReasonText(x)) + '</div>').join("") + '</details>' : ""),
      (() => {
        const st = getStoryState(c);
        const sm = built.storyMeta || {};
        const le = st.last_extraction || null;
        const memsHtml = (sm.recalledMemories && sm.recalledMemories.length)
          ? sm.recalledMemories.map((m) => '<div class="rp-item"><div><strong>' + esc(m.source || "memory") + '</strong> · imp ' + Number(m.importance || 0).toFixed(2) + '</div><div class="rp-item-sub">' + esc(m.content) + '</div></div>').join("")
          : '<div class="muted small" style="padding:6px">No episodic memories recalled for this turn.</div>';
        const exHtml = le
          ? '<div class="rp-insp-card"><strong>Last Story Extraction (Turn ' + (le.turn || 0) + ')</strong><div class="rp-item-sub">' + esc((le.changes || []).join(" · ") || "No changes detected") + (le.proactiveAction ? " · ⚡ Proactive: " + esc(le.proactiveAction.character) : "") + (le.worldEvent ? " · 🌩 World Event" : "") + '</div></div>'
          : "";
        return exHtml +
          '<div class="rp-insp-grid" style="margin:6px 0">' +
          '  <span class="rp-tag">Memories recalled: ' + (sm.recalledMemories?.length || 0) + '</span>' +
          '  <span class="rp-tag">Beliefs: ' + (sm.beliefsCount || 0) + '</span>' +
          '  <span class="rp-tag">Goals: ' + (sm.goalsCount || 0) + '</span>' +
          '  <span class="rp-tag">Knowledge files: ' + (sm.knowledgeCount || 0) + '</span>' +
          (sm.proseRulesApplied ? '  <span class="rp-tag ok">Prose rules active</span>' : "") +
          '</div>' +
          (sm.needsGuidance ? '<div class="rp-insp-card"><strong>Needs Guidance Injected</strong><div class="rp-item-sub">' + esc(sm.needsGuidance) + '</div></div>' : "") +
          '<strong style="font-size:13px">Recalled Memories (' + esc(targetChar.name) + ')</strong>' +
          '<div class="rp-list-box" id="rp-insp-memories">' + memsHtml + '</div>';
      })(),
      '<strong style="font-size:13px">Activated Lorebook Entries</strong>',
      '<div class="rp-list-box">' + actHtml + '</div>',
      '<strong style="font-size:13px">' + (built.privateChatMeta?.isolated ? 'Exact Private-Chat Prompt Sent as ' : 'Exact Prompt Sent as ') + esc(targetChar.name) + ' (' + esc(built.template.name) + ')</strong>',
      '<pre class="rp-pre" id="rp-insp-pre">' + esc(built.formattedText) + '</pre>',
    ].join("");
    const { close } = showModal("Prompt & Naturalness Inspector", body, '<button type="button" class="btn" id="rp-insp-copy">Copy Prompt</button><span class="spacer"></span><button type="button" class="btn primary" id="rp-insp-ok">Close</button>');
    $("#rp-insp-char")?.addEventListener("change", (e) => { close(); openInspectorModal(e.target.value); });
    $("#rp-insp-ok").addEventListener("click", close);
    $("#rp-insp-copy").addEventListener("click", () => { copyText(built.formattedText); toast("Prompt copied"); });
  }

  // ---------- Story Mode Drawer (v2.7.0): Settings, Prose Rules, Needs Config ----------
  function openStoryModeModal(initialTab = "settings") {
    const c = currentChat(); if (!c) { toast("Open a story first.", true); return; }
    if (isLocked()) { toast("Unlock Privacy Lock first.", true); return; }
    const st = getStoryState(c);
    const set = st.settings;
    let draftNeeds = set.needsConfig.map((n) => ({ ...n }));
    const body = [
      '<div class="rp-tabs" style="margin-bottom:10px">',
      '  <button type="button" class="rp-tab' + (initialTab === "settings" ? " active" : "") + '" data-smt="settings">📜 Story</button>',
      '  <button type="button" class="rp-tab' + (initialTab === "prose" ? " active" : "") + '" data-smt="prose">✍ Prose Rules</button>',
      '  <button type="button" class="rp-tab' + (initialTab === "needs" ? " active" : "") + '" data-smt="needs">💧 Needs</button>',
      '</div>',
      '<div id="rp-sm-pane-settings"' + (initialTab === "settings" ? "" : " hidden") + '>',
      '  <div class="rp-nat-list">',
      '    <label class="rp-check-card"><input id="rp-sm-narrator" type="checkbox"' + (set.narratorMode ? " checked" : "") + ' /><div><strong>📖 Narrator mode (off by default)</strong><div class="muted small">Single narrator voice writes each turn as story prose weaving setting, actions &amp; dialogue.</div></div></label>',
      '    <label class="rp-check-card"><input id="rp-sm-header" type="checkbox"' + (set.sceneHeader ? " checked" : "") + ' /><div><strong>📍 Scene header bar</strong><div class="muted small">Track location, time, weather &amp; presence with /skip and /scene transitions.</div></div></label>',
      '    <label class="rp-check-card"><input id="rp-sm-spaces" type="checkbox"' + (set.characterSpaces ? " checked" : "") + ' /><div><strong>🧠 Private Character Spaces</strong><div class="muted small">Each character keeps isolated memories, needs, goals, secrets, beliefs &amp; knowledge files.</div></div></label>',
      '    <label class="rp-check-card"><input id="rp-sm-seed" type="checkbox"' + (set.seedStartingGoals !== false ? " checked" : "") + ' /><div><strong>🎯 Auto-seed starting goals &amp; secret</strong><div class="muted small">When a chat starts or a character joins, seed their initial goals, secret, and inner state from their card.</div></div></label>',
      '    <label class="rp-check-card"><input id="rp-sm-autonomy" type="checkbox"' + (set.characterAutonomy !== false ? " checked" : "") + ' /><div><strong>🎭 Living character autonomy</strong><div class="muted small">Keep characters grounded, emotional, and autonomous — able to disagree, deflect, and act on their own wants.</div></div></label>',
      '    <label class="rp-check-card"><input id="rp-sm-ltrecall" type="checkbox"' + (set.longTermRecall !== false ? " checked" : "") + ' /><div><strong>🔎 Long-term memory recall</strong><div class="muted small">Recall specific past moments trimmed out of long chats using lightweight keyword/entity matching, respecting each character\'s witnessed space.</div></div></label>',
      '    <label class="rp-field"><span>Mature content</span>' + segControl("rp-sm-mature", [["off", "Off"], ["fits", "When it fits the scene"], ["explicit", "Explicit"]], set.matureContent || "fits") + '<select id="rp-sm-mature" class="rp-seg-native" hidden>' + [["off", "Off"], ["fits", "When it fits the scene"], ["explicit", "Explicit"]].map(([v, l]) => '<option value="' + v + '"' + ((set.matureContent || "fits") === v ? " selected" : "") + ">" + l + "</option>").join("") + '</select><div class="muted small">How openly characters handle sex, violence, and crude language. They always stay true to their card, and sexual content only ever involves adults (18+).</div></label>',
      '    <label class="rp-field"><span>Default background model (all stories)</span><select id="rp-sm-bgdefault"><option value="">Same as chat (default)</option></select><div class="muted small">Used by every story whose Background model is "Use default". Saved to your account, so loading a small model is not enough by itself: pick it here once.</div></label>',
      '    <label class="rp-field"><span>Background model (this story)</span><select id="rp-sm-bgmodel"><option value="">Use default</option><option value="__same__">Same as chat</option></select><div id="rp-sm-bgmodel-warn" class="muted small" style="display:none;color:#f5c26b">Heads up: this model is not loaded right now. Picking an unloaded model makes LM Studio load it into VRAM on the next background call.</div><div class="muted small">Used for story extraction, memories, goals, seeding, relationships, speaker picks, follow-ups, summaries, and world events. Tip: a small model like Qwen3-4B can run CPU-only (GPU offload 0 in LM Studio) so it runs in parallel without competing with your main model on the GPU.</div></label>',
      '    <div class="rp-grid2" style="margin:2px 0 6px">',
      '      <label class="rp-field"><span>🎬 Plot director</span>' + segControl("rp-sm-director", [["off", "Off"], ["subtle", "Subtle (default)"], ["active", "Active"]], set.plotDirector || "subtle") + '<select id="rp-sm-director" class="rp-seg-native" hidden>' + [["off", "Off"], ["subtle", "Subtle (default)"], ["active", "Active"]].map(([v, l]) => '<option value="' + v + '"' + ((set.plotDirector || "subtle") === v ? " selected" : "") + ">" + l + "</option>").join("") + '</select></label>',
      '      <label class="rp-field"><span>Director every N turns</span><input id="rp-sm-direv" type="number" min="2" max="20" value="' + esc(String(set.plotDirectorEvery || 4)) + '" /></label>',
      '    </div>',
      '    <div class="rp-grid2" style="margin:4px 0 6px">',
      '      <label class="rp-field"><span>🔊 Default voice engine</span>' + segControl("rp-sm-veng", [["builtin", "Built-in (browser)"], ["rig", "Rig voices (Kokoro-82M)"], ["clone", "Custom voice (clone)"]], set.voiceEngine || "builtin") + '<select id="rp-sm-veng" class="rp-seg-native" hidden>' + [["builtin", "Built-in (browser)"], ["rig", "Rig voices (Kokoro-82M)"], ["clone", "Custom voice (clone)"]].map(([v, l]) => '<option value="' + v + '"' + ((set.voiceEngine || "builtin") === v ? " selected" : "") + ">" + l + "</option>").join("") + '</select></label>',
      '      <label class="rp-field"><span>Voice reading mode</span>' + segControl("rp-sm-vmode", [["all", "Read everything"], ["dialogue", "Dialogue only"], ["split", "Dialogue + narrator voice"]], set.voiceReadMode || "all") + '<select id="rp-sm-vmode" class="rp-seg-native" hidden>' + [["all", "Read everything"], ["dialogue", "Dialogue only"], ["split", "Dialogue + narrator voice"]].map(([v, l]) => '<option value="' + v + '"' + ((set.voiceReadMode || "all") === v ? " selected" : "") + ">" + l + "</option>").join("") + '</select></label>',
      '    </div>',
      '    <div class="rp-grid2" style="margin:2px 0 6px">',
      '      <label class="rp-field"><span>Narrator voice (split mode)</span><select id="rp-sm-vnarr">' + RP().KOKORO_VOICES.map((v) => '<option value="' + v + '"' + ((set.voiceNarratorVoice || "bm_george") === v ? " selected" : "") + '>' + v + '</option>').join("") + '</select></label>',
      '      <div style="display:flex;flex-direction:column;gap:4px;justify-content:center"><label class="small"><input id="rp-sm-vauto" type="checkbox"' + (set.voiceAutoRead ? " checked" : "") + ' /> Auto-read new replies</label><label class="small"><input id="rp-sm-vthoughts" type="checkbox"' + (set.voiceSkipThoughts !== false ? " checked" : "") + ' /> Skip private thoughts</label></div>',
      '    </div>',
      '    <div class="row-btns" style="margin:2px 0 6px;flex-wrap:wrap"><button type="button" class="btn sm" id="rp-sm-vinst-rig">⬇ Install Rig Voices (Kokoro-82M, ~330 MB)</button><button type="button" class="btn sm" id="rp-sm-vinst-clone">⬇ Install Voice Clone (F5-TTS, ~1.2 GB)</button><span id="rp-sm-vinst-st" class="muted small"></span></div>',
      '    <label class="rp-field"><span>Context size (tokens)</span><input id="rp-sm-ctx" type="number" min="0" step="512" placeholder="Auto" value="' + esc(set.contextSize ? String(set.contextSize) : "") + '" /><div class="muted small">Auto uses the context length the model is loaded with' + (loadedContextLength() ? ' (' + loadedContextLength().toLocaleString() + ' now)' : '') + '. Enter a smaller size to limit prompts; values above the loaded length are capped.</div></label>',
      '    <label class="rp-check-card"><input id="rp-sm-extract" type="checkbox"' + (set.autoExtract ? " checked" : "") + ' /><div><strong>🔄 Auto-extract story updates</strong><div class="muted small">One cheap background call updates scene, needs, story state, NPCs, beliefs &amp; memories.</div></div></label>',
      '    <div class="rp-grid3" style="margin:2px 0 6px">',
      '      <label>Extract / N turns<input id="rp-sm-exn" type="number" min="0" max="20" value="' + set.extractEvery + '" /></label>',
      '      <label>Memories / N turns<input id="rp-sm-memn" type="number" min="0" max="20" value="' + set.memoryEvery + '" /></label>',
      '      <label>Goals / N turns<input id="rp-sm-goaln" type="number" min="0" max="30" value="' + set.goalEvolveEvery + '" /></label>',
      '    </div>',
      '    <label class="rp-check-card"><input id="rp-sm-proact" type="checkbox"' + (set.proactiveActions ? " checked" : "") + ' /><div><strong>⚡ Proactive character actions</strong><div class="muted small">Characters act on their goals unprompted in auto mode or between turns.</div></div></label>',
      '    <div class="rp-grid2" style="margin:2px 0 6px">',
      '      <label>Proactive chance (0–1)<input id="rp-sm-pchance" type="number" min="0" max="1" step="0.05" value="' + set.proactiveChance + '" /></label>',
      '      <label>World event chance (0–1)<input id="rp-sm-wchance" type="number" min="0" max="1" step="0.05" value="' + set.worldEventChance + '" /></label>',
      '    </div>',
      '    <label class="rp-check-card"><input id="rp-sm-wevents" type="checkbox"' + (set.worldEvents ? " checked" : "") + ' /><div><strong>🌩 World events</strong><div class="muted small">Occasional unprompted events (weather, arrivals, consequences). Also via /event.</div></div></label>',
      '    <label class="rp-check-card"><input id="rp-sm-npcs" type="checkbox"' + (set.autoNpcs ? " checked" : "") + ' /><div><strong>🎭 On-the-fly NPCs</strong><div class="muted small">Auto-save invented side characters to a chat lorebook.</div></div></label>',
      '    <label class="rp-check-card"><input id="rp-sm-sstate" type="checkbox"' + (set.storyStateEnabled ? " checked" : "") + ' /><div><strong>📦 Story state tracking</strong><div class="muted small">Track inventory, injuries/conditions &amp; key facts.</div></div></label>',
      '    <label class="rp-check-card"><input id="rp-sm-perc" type="checkbox"' + (set.perceptionLimits ? " checked" : "") + ' /><div><strong>👂 Perception limits &amp; whispers</strong><div class="muted small">Whispers only reach targets; asleep/unconscious/distant characters miss scenes.</div></div></label>',
      '    <label class="rp-check-card"><input id="rp-sm-rumor" type="checkbox"' + (set.rumorDistortion ? " checked" : "") + ' /><div><strong>🗣 Rumor distortion</strong><div class="muted small">Second-hand information carries rumor qualifiers when passed on.</div></div></label>',
      '    <label style="margin-top:4px"><span>👁 View mode</span><select id="rp-sm-view"><option value="author"' + (set.viewMode === "author" ? " selected" : "") + '>Author View (see all thoughts, needs &amp; secrets)</option><option value="character"' + (set.viewMode === "character" ? " selected" : "") + '>Character View (only what your character knows)</option></select></label>',
      '  </div>',
      '</div>',
      '<div id="rp-sm-pane-prose"' + (initialTab === "prose" ? "" : " hidden") + '>',
      '  <label class="rp-check-card" style="margin-bottom:8px"><input id="rp-sm-prose-on" type="checkbox"' + (set.proseRulesEnabled ? " checked" : "") + ' /><div><strong>✍ Enable Prose Rules</strong><div class="muted small">Injected into every prompt so replies read like story prose.</div></div></label>',
      '  <label style="margin-bottom:8px"><span>Preset</span><select id="rp-sm-prose-preset">' + Object.entries(RP().PROSE_RULE_PRESETS).map(([k, v]) => '<option value="' + esc(k) + '"' + (set.proseRulesPreset === k ? " selected" : "") + '>' + esc(v.name) + '</option>').join("") + '</select></label>',
      '  <label><span>Editable Prose Rules (supports {{user}}, {{char}})</span><textarea id="rp-sm-prose-txt" rows="6">' + esc(set.proseRulesText) + '</textarea></label>',
      '</div>',
      '<div id="rp-sm-pane-needs"' + (initialTab === "needs" ? "" : " hidden") + '>',
      '  <label class="rp-check-card" style="margin-bottom:8px"><input id="rp-sm-needs-on" type="checkbox"' + (set.needsEnabled ? " checked" : "") + ' /><div><strong>💧 Enable Character Needs</strong><div class="muted small">Resources (higher = better) &amp; Needs (higher = worse), per story.</div></div></label>',
      '  <div class="row-btns" style="margin-bottom:8px;flex-wrap:wrap">',
      '    <select id="rp-sm-needs-preset" style="flex:1;min-width:160px">' + Object.entries(RP().NEEDS_PRESETS).map(([k, v]) => '<option value="' + esc(k) + '"' + (set.needsPresetName === k ? " selected" : "") + '>' + esc(v.name) + '</option>').join("") + '</select>',
      '    <button type="button" class="btn sm" id="rp-sm-needs-load">Load Preset</button>',
      '    <button type="button" class="btn sm" id="rp-sm-needs-add">＋ Add Need</button>',
      '  </div>',
      '  <div id="rp-sm-needs-list" class="rp-list-box" style="max-height:320px"></div>',
      '</div>',
    ].join("");
    const { close } = showModal("📜 Story Mode Settings", body, '<span class="spacer"></span><button type="button" class="btn" id="rp-sm-cancel">Cancel</button><button type="button" class="btn primary" id="rp-sm-save">Save</button>');
    document.querySelectorAll("[data-smt]").forEach((btn) => btn.addEventListener("click", () => {
      const t = btn.dataset.smt;
      document.querySelectorAll("[data-smt]").forEach((b) => b.classList.toggle("active", b === btn));
      ["settings", "prose", "needs"].forEach((k) => { const p = $("#rp-sm-pane-" + k); if (p) p.hidden = k !== t; });
    }));
    $("#rp-sm-prose-preset")?.addEventListener("change", (e) => { const p = RP().PROSE_RULE_PRESETS[e.target.value]; if (p) $("#rp-sm-prose-txt").value = p.text; });
    function renderNeedsEditor() {
      const box = $("#rp-sm-needs-list"); if (!box) return;
      const resItems = draftNeeds.filter((n) => n.group === "resource");
      const needItems = draftNeeds.filter((n) => n.group !== "resource");
      const rowHtml = (item) => {
        const idx = draftNeeds.indexOf(item);
        return '<div class="rp-need-cfg-row" data-idx="' + idx + '">' +
          '<input type="text" class="rp-nc-lbl" value="' + esc(item.label) + '" placeholder="Name" style="width:90px" />' +
          '<select class="rp-nc-grp" style="width:86px"><option value="resource"' + (item.group === "resource" ? " selected" : "") + '>Resource</option><option value="need"' + (item.group !== "resource" ? " selected" : "") + '>Need</option></select>' +
          '<input type="number" class="rp-nc-decay" value="' + item.decayPerHour + '" title="Change per hour" style="width:58px" />' +
          '<label class="small" style="display:flex;align-items:center;gap:3px"><input type="checkbox" class="rp-nc-opt"' + (item.optional ? " checked" : "") + ' />Opt</label>' +
          '<button type="button" class="rp-mini-btn" data-nact="up" title="Move up">↑</button>' +
          '<button type="button" class="rp-mini-btn" data-nact="del" title="Remove">🗑</button></div>';
      };
      box.innerHTML = '<div class="rp-need-grp-hdr">Resources (higher = better)</div>' + (resItems.map(rowHtml).join("") || '<div class="muted small" style="padding:4px">None</div>') + '<div class="rp-need-sep"></div><div class="rp-need-grp-hdr">Needs (higher = worse) · Δ/hr</div>' + (needItems.map(rowHtml).join("") || '<div class="muted small" style="padding:4px">None</div>');
      box.querySelectorAll(".rp-need-cfg-row").forEach((el) => {
        const idx = Number(el.dataset.idx);
        el.querySelector(".rp-nc-lbl")?.addEventListener("input", (e) => { draftNeeds[idx].label = e.target.value; });
        el.querySelector(".rp-nc-grp")?.addEventListener("change", (e) => { draftNeeds[idx].group = e.target.value; renderNeedsEditor(); });
        el.querySelector(".rp-nc-decay")?.addEventListener("input", (e) => { draftNeeds[idx].decayPerHour = Number(e.target.value) || 0; });
        el.querySelector(".rp-nc-opt")?.addEventListener("change", (e) => { draftNeeds[idx].optional = e.target.checked; });
        el.querySelector('[data-nact="del"]')?.addEventListener("click", () => { draftNeeds.splice(idx, 1); renderNeedsEditor(); });
        el.querySelector('[data-nact="up"]')?.addEventListener("click", () => { if (idx > 0) { const tmp = draftNeeds[idx - 1]; draftNeeds[idx - 1] = draftNeeds[idx]; draftNeeds[idx] = tmp; renderNeedsEditor(); } });
      });
    }
    renderNeedsEditor();
    $("#rp-sm-needs-load")?.addEventListener("click", () => { const k = $("#rp-sm-needs-preset").value; const p = RP().NEEDS_PRESETS[k]; if (p) { draftNeeds = p.items.map((x) => ({ ...x })); renderNeedsEditor(); toast("Loaded preset: " + p.name); } });
    $("#rp-sm-needs-add")?.addEventListener("click", () => { draftNeeds.push({ key: "custom_" + Date.now(), label: "Custom", group: "need", min: 0, max: 100, defaultValue: 0, decayPerHour: 2, optional: false, description: "" }); renderNeedsEditor(); });
    {
      const bgSel = $("#rp-sm-bgmodel");
      const bgWarn = $("#rp-sm-bgmodel-warn");
      let bgList = RP().parseLmStudioModels(Array.isArray(state.models) ? state.models : []);
      let userTouched = false;
      const fmtBgOpt = (m) => {
        const gb = m.sizeBytes ? (m.sizeBytes / 1e9).toFixed(1) + " GB" : "";
        const tag = m.loaded ? "● Loaded" : "○ Not loaded";
        const info = [m.params, gb, tag].filter(Boolean).join(" · ");
        return m.key + (info ? " (" + info + ")" : "");
      };
      const updateBgWarn = () => {
        if (!bgSel || !bgWarn) return;
        const val = bgSel.value;
        const m = bgList.find((x) => x.key === val);
        bgWarn.style.display = val && (!m || !m.loaded) ? "" : "none";
      };
      const renderBgOpts = (selectedVal) => {
        if (!bgSel) return;
        const opts = ['<option value="">Use default</option>', '<option value="__same__">Same as chat</option>'];
        const keys = new Set();
        for (const m of bgList) {
          keys.add(m.key);
          opts.push('<option value="' + esc(m.key) + '"' + (selectedVal === m.key ? " selected" : "") + ">" + esc(fmtBgOpt(m)) + "</option>");
        }
        if (selectedVal && !keys.has(selectedVal)) {
          opts.push('<option value="' + esc(selectedVal) + '" selected>' + esc(selectedVal + " (not in current list)") + "</option>");
        }
        bgSel.innerHTML = opts.join("");
        bgSel.value = selectedVal || "";
        updateBgWarn();
      };
      renderBgOpts(set.backgroundModel || "");
      const bgDef = $("#rp-sm-bgdefault");
      const renderBgDefault = (selectedVal) => {
        if (!bgDef) return;
        const opts = ['<option value="">Same as chat (default)</option>'];
        const keys = new Set();
        for (const m of bgList) {
          keys.add(m.key);
          opts.push('<option value="' + esc(m.key) + '"' + (selectedVal === m.key ? " selected" : "") + ">" + esc(fmtBgOpt(m)) + "</option>");
        }
        if (selectedVal && !keys.has(selectedVal)) opts.push('<option value="' + esc(selectedVal) + '" selected>' + esc(selectedVal + " (not in current list)") + "</option>");
        bgDef.innerHTML = opts.join("");
        bgDef.value = selectedVal || "";
      };
      renderBgDefault(globalBackgroundModel());
      bgSel?.addEventListener("change", () => { userTouched = true; updateBgWarn(); });
      fetchRigModelsForPicker().then((fresh) => {
        if (!document.body.contains(bgSel) || !fresh.length) return;
        bgList = fresh;
        renderBgOpts(userTouched ? bgSel.value : (set.backgroundModel || ""));
        renderBgDefault(bgDef && bgDef.dataset.touched ? bgDef.value : globalBackgroundModel());
      }).catch(() => {});
      bgDef?.addEventListener("change", () => { bgDef.dataset.touched = "1"; });
    }
    {
      const vSt = $("#rp-sm-vinst-st");
      const bindInst = (btnId, eng, label) => {
        $(btnId)?.addEventListener("click", async () => {
          const ok = await lmwAsk("Install " + label + " on your rig?", "Downloads and installs into ~/.lmstudio-agent/tts on your PC via the helper.", "Install", "Cancel");
          if (!ok) return;
          if (vSt) vSt.textContent = "Installing " + label + "…";
          try {
            const r = await rigApi("/api/tts/install", { method: "POST", body: { engine: eng }, timeout: 600000 });
            if (vSt) vSt.textContent = r?.ok ? (label + " installed.") : ("Install error: " + (r?.error || "failed"));
          } catch (e) { if (vSt) vSt.textContent = "Install error: " + (e.message || e); }
        });
      };
      bindInst("#rp-sm-vinst-rig", "rig", "Kokoro-82M");
      bindInst("#rp-sm-vinst-clone", "clone", "F5-TTS");
    }
    bindSegControls(document.getElementById("rp-modal-root"));
    $("#rp-sm-cancel").addEventListener("click", close);
    $("#rp-sm-save").addEventListener("click", async () => {
      const nextSettings = RP().normalizeStorySettings({
        narratorMode: $("#rp-sm-narrator").checked, sceneHeader: $("#rp-sm-header").checked, characterSpaces: $("#rp-sm-spaces").checked, seedStartingGoals: $("#rp-sm-seed").checked, characterAutonomy: $("#rp-sm-autonomy").checked,
        autoExtract: $("#rp-sm-extract").checked, extractEvery: Number($("#rp-sm-exn").value), memoryEvery: Number($("#rp-sm-memn").value), goalEvolveEvery: Number($("#rp-sm-goaln").value),
        proactiveActions: $("#rp-sm-proact").checked, proactiveChance: Number($("#rp-sm-pchance").value), worldEvents: $("#rp-sm-wevents").checked, worldEventChance: Number($("#rp-sm-wchance").value),
        autoNpcs: $("#rp-sm-npcs").checked, storyStateEnabled: $("#rp-sm-sstate").checked, perceptionLimits: $("#rp-sm-perc").checked, rumorDistortion: $("#rp-sm-rumor").checked,
        contextSize: Math.max(0, Number($("#rp-sm-ctx")?.value) || 0),
        matureContent: $("#rp-sm-mature")?.value || "fits",
        backgroundModel: ($("#rp-sm-bgmodel")?.value || "").trim(),
        longTermRecall: $("#rp-sm-ltrecall") ? $("#rp-sm-ltrecall").checked : true,
        plotDirector: $("#rp-sm-director")?.value || "subtle",
        plotDirectorEvery: Number($("#rp-sm-direv")?.value) || 4,
        voiceEngine: $("#rp-sm-veng")?.value || "builtin",
        voiceReadMode: $("#rp-sm-vmode")?.value || "all",
        voiceNarratorVoice: $("#rp-sm-vnarr")?.value || "bm_george",
        voiceAutoRead: !!$("#rp-sm-vauto")?.checked,
        voiceSkipThoughts: $("#rp-sm-vthoughts") ? $("#rp-sm-vthoughts").checked : true,
        viewMode: $("#rp-sm-view").value, proseRulesEnabled: $("#rp-sm-prose-on").checked, proseRulesPreset: $("#rp-sm-prose-preset").value, proseRulesText: $("#rp-sm-prose-txt").value,
        needsEnabled: $("#rp-sm-needs-on").checked, needsPresetName: $("#rp-sm-needs-preset").value, needsConfig: draftNeeds,
      });
      await saveStoryState(c.id, (cur) => ({ ...cur, settings: nextSettings }));
      const nextDefault = ($("#rp-sm-bgdefault")?.value || "").trim();
      if (nextDefault !== globalBackgroundModel()) {
        const prefs = { ...(state.settings.agent_prefs || {}), rpBackgroundModel: nextDefault };
        state.settings.agent_prefs = prefs;
        try { await L.saveSettings({ agent_prefs: prefs }); } catch (e) { toast("Could not save the default background model: " + (e.message || e), true); }
      }
      close(); renderBar(); renderMessages(); toast("Story Mode settings saved.");
    });
  }

  // ---------- Character Minds Panel (v2.7.0) ----------
  function openCharacterSpaceModal(initialCharId = null) {
    const c = currentChat(); if (!c) { toast("Open a story first.", true); return; }
    if (isLocked()) { toast("Unlock Privacy Lock first.", true); return; }
    const chars = getChatCharacters(c, currentGroup());
    if (!chars.length) { toast("No characters in this story.", true); return; }
    let activeId = initialCharId || chars[0].id;
    let activeSubTab = "needs";
    const st = getStoryState(c);
    if (st.settings.viewMode === "character") {
      const { close } = showModal("🧠 Character Minds (Character View)", '<div class="rp-insp-card" id="rp-charview-notice"><strong>👁 Character View is active</strong><p class="muted small" style="margin:6px 0 0">Other characters\' private thoughts, needs, goals, secrets, beliefs, and memories are hidden so you only see what your character knows.</p></div>', '<button type="button" class="btn" id="rp-cv-switch">Switch to Author View</button><span class="spacer"></span><button type="button" class="btn primary" id="rp-cv-ok">Close</button>');
      $("#rp-cv-ok").addEventListener("click", close);
      $("#rp-cv-switch").addEventListener("click", async () => { await saveStoryState(c.id, (cur) => ({ ...cur, settings: { ...cur.settings, viewMode: "author" } })); close(); renderBar(); renderMessages(); openCharacterSpaceModal(activeId); });
      return;
    }
    const body = [
      '<div class="rp-char-pills" id="rp-mind-chars">' + chars.map((ch) => '<button type="button" class="rp-pill' + (ch.id === activeId ? " active" : "") + '" data-mchar="' + esc(ch.id) + '">' + esc(ch.name) + '</button>').join("") + '</div>',
      '<div class="rp-tabs" style="margin:8px 0">',
      '  <button type="button" class="rp-tab active" data-mtab="needs">💧 Needs &amp; Mood</button>',
      '  <button type="button" class="rp-tab" data-mtab="goals">🎯 Goals &amp; Secrets</button>',
      '  <button type="button" class="rp-tab" data-mtab="memories">🧠 Memories</button>',
      '  <button type="button" class="rp-tab" data-mtab="beliefs">💭 Beliefs &amp; Files</button>',
      '</div>',
      '<div id="rp-mind-body"></div>',
    ].join("");
    const { close } = showModal("🧠 Character Minds", body, '<span class="spacer"></span><button type="button" class="btn primary" id="rp-mind-done">Done</button>');
    $("#rp-mind-done").addEventListener("click", close);
    function renderMindBody() {
      const box = $("#rp-mind-body"); if (!box) return;
      const curSt = getStoryState(c);
      const ch = byId(S.characters, activeId) || chars[0];
      const sp = RP().ensureCharacterSpace(curSt, ch.id, ch);
      const perc = curSt.presence_states?.[ch.id] || "present";
      if (activeSubTab === "needs") {
        const resCfg = curSt.settings.needsConfig.filter((n) => n.group === "resource");
        const needCfg = curSt.settings.needsConfig.filter((n) => n.group !== "resource");
        const barHtml = (item) => {
          if (item.optional && item.key === "mana" && !sp.manaEnabled) return "";
          const val = Number(sp.needs[item.key] ?? item.defaultValue);
          const pct = Math.max(0, Math.min(100, Math.round(((val - item.min) / Math.max(1, item.max - item.min)) * 100)));
          const tone = item.group === "resource" ? (pct <= 25 ? "crit" : pct <= 50 ? "warn" : "good") : (pct >= 75 ? "crit" : pct >= 50 ? "warn" : "calm");
          return '<div class="rp-need-row" data-need="' + esc(item.key) + '"><div class="rp-need-head"><span class="rp-need-name">' + esc(item.label) + '</span><span class="rp-need-val">' + val + "/" + item.max + '</span></div><div class="rp-need-track"><div class="rp-need-fill ' + tone + '" style="width:' + pct + '%"></div></div><input type="range" class="rp-need-slider" min="' + item.min + '" max="' + item.max + '" value="' + val + '" /></div>';
        };
        const inn = sp.inner || {};
        const opLines = Object.entries(inn.opinions || {}).filter(([k, v]) => k && v);
        const thLines = Array.isArray(inn.thoughtStream) ? inn.thoughtStream : [];
        const joinCsv = (arr) => (Array.isArray(arr) ? arr : []).join("; ");
        const splitCsv = (val, max) => String(val || "").split(";").map((x) => x.trim()).filter(Boolean).slice(0, max);
        box.innerHTML = [
          '<div class="rp-grid2" style="margin-bottom:8px">',
          '  <label><span>Natural temperament</span><input id="rp-mind-baseline" placeholder="Derived from card…" value="' + esc(inn.baseline || "") + '" /></label>',
          '  <label><span>Perception</span><select id="rp-mind-perc">' + RP().PERCEPTION_STATES.map((p) => '<option value="' + p + '"' + (perc === p ? " selected" : "") + '>' + p + '</option>').join("") + '</select></label>',
          '</div>',
          '<div class="rp-grid2" style="margin-bottom:8px">',
          '  <label><span>Mood</span><input id="rp-mind-mood" value="' + esc(sp.mood || inn.baseline || "neutral") + '" /></label>',
          '  <label><span>Emotional intensity (1–5)</span><input id="rp-mind-intensity" type="number" min="1" max="5" value="' + (Number(inn.intensity) || 2) + '" /></label>',
          '</div>',
          '<div class="rp-grid2" style="margin-bottom:8px">',
          '  <label><span>Why they feel this way</span><input id="rp-mind-cause" placeholder="Cause of current mood…" value="' + esc(inn.moodCause || "") + '" /></label>',
          '  <label><span>Lingering aftertaste</span><input id="rp-mind-lingering" placeholder="Emotional echo from earlier…" value="' + esc(inn.lingering || "") + '" /></label>',
          '</div>',
          '<div class="rp-grid2" style="margin-bottom:8px">',
          '  <label><span>Wants right now</span><input id="rp-mind-want" placeholder="Immediate want…" value="' + esc(inn.wantNow || "") + '" /></label>',
          '  <label><span>Holding back / hiding</span><input id="rp-mind-hiding" placeholder="What they are guarding…" value="' + esc(inn.hiding || "") + '" /></label>',
          '</div>',
          '<div class="rp-grid2" style="margin-bottom:8px">',
          '  <label><span>Worries (; separated)</span><input id="rp-mind-worries" placeholder="Current worries…" value="' + esc(joinCsv(inn.worries)) + '" /></label>',
          '  <label><span>Hopes (; separated)</span><input id="rp-mind-hopes" placeholder="Current hopes…" value="' + esc(joinCsv(inn.hopes)) + '" /></label>',
          '</div>',
          '<div class="rp-grid2" style="margin-bottom:8px">',
          '  <label><span>Fears (; separated)</span><input id="rp-mind-fears" placeholder="Underlying fears…" value="' + esc(joinCsv(inn.fears)) + '" /></label>',
          '  <label><span>Desires (; separated)</span><input id="rp-mind-desires" placeholder="Personal desires…" value="' + esc(joinCsv(inn.desires)) + '" /></label>',
          '</div>',
          '<label style="margin-bottom:8px"><span>Personal plans (; separated)</span><input id="rp-mind-plans" placeholder="Private agendas or next moves…" value="' + esc(joinCsv(inn.plans)) + '" /></label>',
          opLines.length ? '<div class="small muted" style="margin:0 0 8px"><strong>Feelings about others:</strong> ' + opLines.map(([k, v]) => esc(k) + ' — ' + esc(v)).join(' · ') + '</div>' : '',
          thLines.length ? '<div class="small muted" style="margin:0 0 8px"><strong>Recent private thoughts:</strong><br>' + thLines.slice(-4).map((t) => (t.silent ? '💭 [silent] ' : '• ') + esc(t.text)).join('<br>') + '</div>' : '',
          '<label class="rp-check-inline" style="margin-bottom:8px"><input id="rp-mind-mana" type="checkbox"' + (sp.manaEnabled ? " checked" : "") + ' /><span>Mana applicable to ' + esc(ch.name) + '</span></label>',
          '<div class="rp-needs-group" data-group="resource"><div class="rp-need-grp-hdr">Resources (higher = better)</div>' + resCfg.map(barHtml).join("") + '</div>',
          '<div class="rp-need-sep"></div>',
          '<div class="rp-needs-group" data-group="need"><div class="rp-need-grp-hdr">Needs (higher = worse)</div>' + needCfg.map(barHtml).join("") + '</div>',
        ].join("");
        const saveInn = async (patch) => { sp.inner = { ...(sp.inner || {}), ...patch }; await saveStoryState(c.id, (s) => ({ ...s, spaces: { ...s.spaces, [ch.id]: sp } })); };
        $("#rp-mind-baseline")?.addEventListener("change", (e) => saveInn({ baseline: e.target.value.trim() }));
        $("#rp-mind-mood")?.addEventListener("change", async (e) => { sp.mood = e.target.value.trim() || sp.inner?.baseline || "neutral"; await saveInn({ mood: sp.mood, moodTurns: 0 }); });
        $("#rp-mind-intensity")?.addEventListener("change", (e) => saveInn({ intensity: Math.max(1, Math.min(5, Number(e.target.value) || 2)) }));
        $("#rp-mind-cause")?.addEventListener("change", (e) => saveInn({ moodCause: e.target.value.trim() }));
        $("#rp-mind-lingering")?.addEventListener("change", (e) => saveInn({ lingering: e.target.value.trim(), lingeringTurns: e.target.value.trim() ? 3 : 0 }));
        $("#rp-mind-want")?.addEventListener("change", (e) => saveInn({ wantNow: e.target.value.trim() }));
        $("#rp-mind-hiding")?.addEventListener("change", (e) => saveInn({ hiding: e.target.value.trim() }));
        $("#rp-mind-worries")?.addEventListener("change", (e) => saveInn({ worries: splitCsv(e.target.value, 3) }));
        $("#rp-mind-hopes")?.addEventListener("change", (e) => saveInn({ hopes: splitCsv(e.target.value, 3) }));
        $("#rp-mind-fears")?.addEventListener("change", (e) => saveInn({ fears: splitCsv(e.target.value, 2) }));
        $("#rp-mind-desires")?.addEventListener("change", (e) => saveInn({ desires: splitCsv(e.target.value, 3) }));
        $("#rp-mind-plans")?.addEventListener("change", (e) => saveInn({ plans: splitCsv(e.target.value, 3) }));
        $("#rp-mind-perc")?.addEventListener("change", async (e) => { await setCharacterPerception(ch.id, e.target.value); toast(ch.name + " perception: " + e.target.value); });
        $("#rp-mind-mana")?.addEventListener("change", async (e) => { sp.manaEnabled = e.target.checked; sp.needs = RP().initCharacterNeeds(curSt.settings.needsConfig, sp.needs, { manaEnabled: sp.manaEnabled }); await saveStoryState(c.id, (s) => ({ ...s, spaces: { ...s.spaces, [ch.id]: sp } })); renderMindBody(); });
        box.querySelectorAll(".rp-need-row").forEach((row) => { const k = row.dataset.need; row.querySelector(".rp-need-slider")?.addEventListener("change", async (e) => { sp.needs[k] = Number(e.target.value); await saveStoryState(c.id, (s) => ({ ...s, spaces: { ...s.spaces, [ch.id]: sp } })); renderMindBody(); }); });
        return;
      }
      if (activeSubTab === "goals") {
        const gRow = (scope, g, idx) => '<div class="rp-item"><div class="rp-item-body"><div class="rp-item-name">' + esc(g.text) + '</div><div class="rp-item-sub">Status: ' + esc(g.status) + '</div></div><div class="rp-item-acts"><button type="button" class="rp-mini-btn" data-gdone="' + scope + ":" + idx + '" title="Toggle done">✓</button><button type="button" class="rp-mini-btn" data-gdel="' + scope + ":" + idx + '" title="Delete">🗑</button></div></div>';
        const sRow = (sec, idx) => '<div class="rp-item"><div class="rp-item-body"><div class="rp-item-name">' + esc(sec.text) + '</div><div class="rp-item-sub">Slip risk: ' + esc(sec.slipRisk) + (sec.slipped ? " · Slipped!" : "") + '</div></div><div class="rp-item-acts"><button type="button" class="rp-mini-btn" data-sdel="' + idx + '">🗑</button></div></div>';
        box.innerHTML = [
          '<strong class="small">Long-term goals</strong>',
          '<div class="rp-list-box" style="max-height:110px">' + (sp.goals.longTerm.map((g, i) => gRow("longTerm", g, i)).join("") || '<div class="muted small" style="padding:6px">None yet.</div>') + '</div>',
          '<div class="row-btns" style="margin:4px 0 8px"><input id="rp-add-lt" placeholder="Add long-term goal…" style="flex:1" /><button type="button" class="btn sm" id="rp-btn-add-lt">Add</button></div>',
          '<strong class="small">Current scene goals</strong>',
          '<div class="rp-list-box" style="max-height:110px">' + (sp.goals.shortTerm.map((g, i) => gRow("shortTerm", g, i)).join("") || '<div class="muted small" style="padding:6px">None yet.</div>') + '</div>',
          '<div class="row-btns" style="margin:4px 0 8px"><input id="rp-add-st" placeholder="Add scene goal…" style="flex:1" /><button type="button" class="btn sm" id="rp-btn-add-st">Add</button></div>',
          '<strong class="small">Hidden secrets</strong>',
          '<div class="rp-list-box" style="max-height:110px">' + (sp.secrets.map(sRow).join("") || '<div class="muted small" style="padding:6px">No hidden secrets.</div>') + '</div>',
          '<div class="row-btns" style="margin-top:4px"><input id="rp-add-sec" placeholder="Add secret…" style="flex:1" /><select id="rp-add-sec-risk" style="width:76px"><option value="low">Low</option><option value="med">Med</option><option value="high">High</option></select><button type="button" class="btn sm" id="rp-btn-add-sec">Add</button></div>',
        ].join("");
        $("#rp-btn-add-lt")?.addEventListener("click", async () => { const v = $("#rp-add-lt").value.trim(); if (!v) return; sp.goals.longTerm.push({ id: "g_" + Date.now(), text: v, status: "active" }); await saveStoryState(c.id, (s) => ({ ...s, spaces: { ...s.spaces, [ch.id]: sp } })); renderMindBody(); });
        $("#rp-btn-add-st")?.addEventListener("click", async () => { const v = $("#rp-add-st").value.trim(); if (!v) return; sp.goals.shortTerm.push({ id: "g_" + Date.now(), text: v, status: "active" }); await saveStoryState(c.id, (s) => ({ ...s, spaces: { ...s.spaces, [ch.id]: sp } })); renderMindBody(); });
        $("#rp-btn-add-sec")?.addEventListener("click", async () => { const v = $("#rp-add-sec").value.trim(); if (!v) return; sp.secrets.push({ id: "sec_" + Date.now(), text: v, slipRisk: $("#rp-add-sec-risk").value, slipped: false }); await saveStoryState(c.id, (s) => ({ ...s, spaces: { ...s.spaces, [ch.id]: sp } })); renderMindBody(); });
        box.querySelectorAll("[data-gdone]").forEach((b) => b.addEventListener("click", async () => { const [sc, idx] = b.dataset.gdone.split(":"); const g = sp.goals[sc]?.[Number(idx)]; if (!g) return; g.status = g.status === "done" ? "active" : "done"; await saveStoryState(c.id, (s) => ({ ...s, spaces: { ...s.spaces, [ch.id]: sp } })); renderMindBody(); }));
        box.querySelectorAll("[data-gdel]").forEach((b) => b.addEventListener("click", async () => { const [sc, idx] = b.dataset.gdel.split(":"); sp.goals[sc]?.splice(Number(idx), 1); await saveStoryState(c.id, (s) => ({ ...s, spaces: { ...s.spaces, [ch.id]: sp } })); renderMindBody(); }));
        box.querySelectorAll("[data-sdel]").forEach((b) => b.addEventListener("click", async () => { sp.secrets.splice(Number(b.dataset.sdel), 1); await saveStoryState(c.id, (s) => ({ ...s, spaces: { ...s.spaces, [ch.id]: sp } })); renderMindBody(); }));
        return;
      }
      if (activeSubTab === "memories") {
        const mems = getCharMemories(ch.id);
        box.innerHTML = [
          '<div class="rp-list-box" style="max-height:240px">' + (mems.map((m) => '<div class="rp-item"><div class="rp-item-body"><div class="rp-item-name">' + esc(m.content) + '</div><div class="rp-item-sub">Imp: ' + Number(m.importance || 0.5).toFixed(2) + " · Turn " + (m.turn_created || 0) + " · " + esc(m.source || "witnessed") + (m.faded ? " · faded" : "") + '</div></div><button type="button" class="rp-mini-btn" data-mdel="' + esc(m.id) + '">🗑</button></div>').join("") || '<div class="muted small" style="padding:8px">No memories stored for ' + esc(ch.name) + ' yet.</div>') + '</div>',
          '<div class="row-btns" style="margin-top:8px"><input id="rp-add-mem" placeholder="Add memory for ' + esc(ch.name) + '…" style="flex:1" /><input id="rp-add-mem-imp" type="number" min="0.1" max="1" step="0.1" value="0.7" style="width:62px" title="Importance (0.1–1.0)" /><button type="button" class="btn sm" id="rp-btn-add-mem">Add</button></div>',
        ].join("");
        $("#rp-btn-add-mem")?.addEventListener("click", async () => { const content = $("#rp-add-mem").value.trim(); if (!content || !uid()) return; const nowIso = new Date().toISOString(); const row = { user_id: uid(), chat_id: c.id, character_id: ch.id, content, importance: Math.max(0.1, Math.min(1, Number($("#rp-add-mem-imp").value) || 0.7)), tags: [], turn_created: curSt.scene.turnCount || 0, last_recalled_turn: curSt.scene.turnCount || 0, source: "manual", faded: false, created_at: nowIso, updated_at: nowIso }; const { data, error } = await sb.from("rp_character_memories").insert(row).select().single(); if (error) { toast(error.message, true); return; } S.memories.unshift(data); renderMindBody(); });
        box.querySelectorAll("[data-mdel]").forEach((b) => b.addEventListener("click", async () => { const id = b.dataset.mdel; await sb.from("rp_character_memories").delete().eq("id", id); S.memories = S.memories.filter((x) => x.id !== id); renderMindBody(); }));
        return;
      }
      const kEntries = Object.entries(sp.knowledge || {});
      box.innerHTML = [
        '<strong class="small">Beliefs (what ' + esc(ch.name) + ' thinks is true)</strong>',
        '<div class="rp-list-box" style="max-height:130px">' + (sp.beliefs.map((b, i) => '<div class="rp-item"><div class="rp-item-body"><div class="rp-item-name">' + esc(b.text) + '</div><div class="rp-item-sub">' + esc(b.source) + (b.possiblyFalse ? " · ⚠ possibly false / lie" : "") + '</div></div><button type="button" class="rp-mini-btn" data-bdel="' + i + '">🗑</button></div>').join("") || '<div class="muted small" style="padding:6px">No beliefs recorded yet.</div>') + '</div>',
        '<div class="row-btns" style="margin:4px 0 10px"><input id="rp-add-bel" placeholder="Add belief…" style="flex:1" /><label class="small" style="display:flex;align-items:center;gap:3px"><input id="rp-add-bel-false" type="checkbox" />Lie?</label><button type="button" class="btn sm" id="rp-btn-add-bel">Add</button></div>',
        '<strong class="small">Knowledge files (about others)</strong>',
        '<div class="rp-list-box" style="max-height:140px">' + (kEntries.map(([oid, info]) => { const oName = oid === "user" ? activePersona().name : (byId(S.characters, oid)?.name || info.name || oid); return '<div class="rp-item"><div class="rp-item-body"><div class="rp-item-name">' + esc(info.name || oName) + '</div><div class="rp-item-sub">' + esc([info.appearance, info.secrets?.length ? "Secrets: " + info.secrets.join(", ") : "", info.history?.join("; ")].filter(Boolean).join(" · ") || "Met") + '</div></div></div>'; }).join("") || '<div class="muted small" style="padding:6px">No knowledge files yet.</div>') + '</div>',
      ].join("");
      $("#rp-btn-add-bel")?.addEventListener("click", async () => { const text = $("#rp-add-bel").value.trim(); if (!text) return; sp.beliefs.push({ id: "bel_" + Date.now(), text, source: "told", confidence: 0.85, possiblyFalse: $("#rp-add-bel-false").checked, createdTurn: curSt.scene.turnCount || 0 }); await saveStoryState(c.id, (s) => ({ ...s, spaces: { ...s.spaces, [ch.id]: sp } })); renderMindBody(); });
      box.querySelectorAll("[data-bdel]").forEach((b) => b.addEventListener("click", async () => { sp.beliefs.splice(Number(b.dataset.bdel), 1); await saveStoryState(c.id, (s) => ({ ...s, spaces: { ...s.spaces, [ch.id]: sp } })); renderMindBody(); }));
    }
    document.querySelectorAll("[data-mchar]").forEach((btn) => btn.addEventListener("click", () => { activeId = btn.dataset.mchar; document.querySelectorAll("[data-mchar]").forEach((b) => b.classList.toggle("active", b === btn)); renderMindBody(); }));
    document.querySelectorAll("[data-mtab]").forEach((btn) => btn.addEventListener("click", () => { activeSubTab = btn.dataset.mtab; document.querySelectorAll("[data-mtab]").forEach((b) => b.classList.toggle("active", b === btn)); renderMindBody(); }));
    renderMindBody();
  }

  // ---------- Story State & NPCs Panel (v2.7.0) ----------
  function openStoryStateModal(initialTab = "state") {
    const c = currentChat(); if (!c) { toast("Open a story first.", true); return; }
    if (isLocked()) { toast("Unlock Privacy Lock first.", true); return; }
    const st = getStoryState(c);
    const chars = getChatCharacters(c, currentGroup());
    const persona = activePersona();
    const ownerOpts = [{ id: "user", name: persona.name }, ...chars.map((x) => ({ id: x.id, name: x.name }))];
    const npcBook = st.npc_lorebook_id ? byId(S.lorebooks, st.npc_lorebook_id) : S.lorebooks.find((b) => b.scope === "chat" && b.chat_id === c.id);
    const npcEntries = npcBook ? (S.entriesByBook.get(npcBook.id) || []) : [];
    const body = [
      '<div class="rp-tabs" style="margin-bottom:10px">',
      '  <button type="button" class="rp-tab' + (initialTab === "state" ? " active" : "") + '" data-sst="state">📦 Inventory &amp; Facts</button>',
      '  <button type="button" class="rp-tab' + (initialTab === "scene" ? " active" : "") + '" data-sst="scene">📍 Scene Header</button>',
      '  <button type="button" class="rp-tab' + (initialTab === "npcs" ? " active" : "") + '" data-sst="npcs">🎭 NPCs (' + npcEntries.length + ')</button>',
      '</div>',
      '<div id="rp-ss-pane-state"' + (initialTab === "state" ? "" : " hidden") + '>',
      '  <strong class="small">Inventory</strong><div id="rp-ss-inv" class="rp-list-box" style="max-height:110px"></div>',
      '  <div class="row-btns" style="margin:4px 0 8px"><select id="rp-ss-inv-who" style="width:110px">' + ownerOpts.map((o) => '<option value="' + esc(o.id) + '">' + esc(o.name) + '</option>').join("") + '</select><input id="rp-ss-inv-item" placeholder="Add item…" style="flex:1" /><button type="button" class="btn sm" id="rp-ss-inv-add">Add</button></div>',
      '  <strong class="small">Injuries &amp; Conditions</strong><div id="rp-ss-cond" class="rp-list-box" style="max-height:100px"></div>',
      '  <div class="row-btns" style="margin:4px 0 8px"><select id="rp-ss-cond-who" style="width:110px">' + ownerOpts.map((o) => '<option value="' + esc(o.id) + '">' + esc(o.name) + '</option>').join("") + '</select><input id="rp-ss-cond-item" placeholder="Add condition…" style="flex:1" /><button type="button" class="btn sm" id="rp-ss-cond-add">Add</button></div>',
      '  <strong class="small">Key Story Facts</strong><div id="rp-ss-facts" class="rp-list-box" style="max-height:110px"></div>',
      '  <div class="row-btns" style="margin-top:4px"><input id="rp-ss-fact-txt" placeholder="Add important fact…" style="flex:1" /><button type="button" class="btn sm" id="rp-ss-fact-add">Add</button></div>',
      '</div>',
      '<div id="rp-ss-pane-scene"' + (initialTab === "scene" ? "" : " hidden") + '>',
      '  <div class="rp-grid2">',
      '    <label>Location<input id="rp-sc-in-loc" value="' + esc(st.scene.location) + '" placeholder="Silver Comet bridge" /></label>',
      '    <label>Time<input id="rp-sc-in-time" value="' + esc(st.scene.time) + '" placeholder="8:00 PM / Night" /></label>',
      '    <label>Date / Day<input id="rp-sc-in-date" value="' + esc(st.scene.date) + '" placeholder="Day 1" /></label>',
      '    <label>Weather<input id="rp-sc-in-weather" value="' + esc(st.scene.weather) + '" placeholder="Rainy, cold" /></label>',
      '  </div>',
      '  <div class="row-btns" style="margin-top:10px;flex-wrap:wrap"><button type="button" class="btn sm" id="rp-sc-save-btn">Save Scene Header</button><button type="button" class="btn sm" id="rp-sc-skip-3h">⏩ Skip 3 hours</button><button type="button" class="btn sm" id="rp-sc-ev-btn">🌩 Trigger World Event</button></div>',
      '</div>',
      '<div id="rp-ss-pane-npcs"' + (initialTab === "npcs" ? "" : " hidden") + '>',
      '  <div class="rp-list-box" style="max-height:280px">' + (npcEntries.map((e) => '<div class="rp-item"><div class="rp-item-body"><div class="rp-item-name">' + esc((e.comment || "").replace(/^NPC:\s*/i, "") || e.keys?.[0] || "NPC") + '</div><div class="rp-item-sub">' + esc(e.content) + '</div></div><button type="button" class="btn sm" data-promote="' + esc(e.id) + '">Promote</button></div>').join("") || '<div class="muted small" style="padding:8px">No auto-discovered NPCs yet.</div>') + '</div>',
      '</div>',
    ].join("");
    const { close } = showModal("📦 Story State & World", body, '<span class="spacer"></span><button type="button" class="btn primary" id="rp-ss-ok">Close</button>');
    $("#rp-ss-ok").addEventListener("click", close);
    document.querySelectorAll("[data-sst]").forEach((btn) => btn.addEventListener("click", () => { const t = btn.dataset.sst; document.querySelectorAll("[data-sst]").forEach((b) => b.classList.toggle("active", b === btn)); ["state", "scene", "npcs"].forEach((k) => { const p = $("#rp-ss-pane-" + k); if (p) p.hidden = k !== t; }); }));
    function renderStateLists() {
      const cur = getStoryState(c).state;
      const nameOf = (id) => ownerOpts.find((o) => o.id === id)?.name || id;
      const invBox = $("#rp-ss-inv");
      if (invBox) {
        const rows = [];
        for (const [who, items] of Object.entries(cur.inventory || {})) for (const it of (items || [])) rows.push('<div class="rp-item"><div class="rp-item-body"><div class="rp-item-name">' + esc(it) + '</div><div class="rp-item-sub">' + esc(nameOf(who)) + '</div></div><button type="button" class="rp-mini-btn" data-dinv="' + esc(who) + "::" + esc(it) + '">🗑</button></div>');
        invBox.innerHTML = rows.join("") || '<div class="muted small" style="padding:6px">No items tracked.</div>';
        invBox.querySelectorAll("[data-dinv]").forEach((b) => b.addEventListener("click", async () => { const [w, it] = b.dataset.dinv.split("::"); await saveStoryState(c.id, (s) => ({ ...s, state: { ...s.state, inventory: { ...s.state.inventory, [w]: (s.state.inventory[w] || []).filter((x) => x !== it) } } })); renderStateLists(); }));
      }
      const condBox = $("#rp-ss-cond");
      if (condBox) {
        const rows = [];
        for (const [who, items] of Object.entries(cur.conditions || {})) for (const it of (items || [])) rows.push('<div class="rp-item"><div class="rp-item-body"><div class="rp-item-name">' + esc(it) + '</div><div class="rp-item-sub">' + esc(nameOf(who)) + '</div></div><button type="button" class="rp-mini-btn" data-dcond="' + esc(who) + "::" + esc(it) + '">🗑</button></div>');
        condBox.innerHTML = rows.join("") || '<div class="muted small" style="padding:6px">No conditions tracked.</div>';
        condBox.querySelectorAll("[data-dcond]").forEach((b) => b.addEventListener("click", async () => { const [w, it] = b.dataset.dcond.split("::"); await saveStoryState(c.id, (s) => ({ ...s, state: { ...s.state, conditions: { ...s.state.conditions, [w]: (s.state.conditions[w] || []).filter((x) => x !== it) } } })); renderStateLists(); }));
      }
      const fBox = $("#rp-ss-facts");
      if (fBox) {
        fBox.innerHTML = (cur.facts || []).map((f, i) => '<div class="rp-item"><div class="rp-item-body"><div class="rp-item-name">' + esc(f) + '</div></div><button type="button" class="rp-mini-btn" data-dfact="' + i + '">🗑</button></div>').join("") || '<div class="muted small" style="padding:6px">No facts recorded.</div>';
        fBox.querySelectorAll("[data-dfact]").forEach((b) => b.addEventListener("click", async () => { const idx = Number(b.dataset.dfact); await saveStoryState(c.id, (s) => ({ ...s, state: { ...s.state, facts: s.state.facts.filter((_, j) => j !== idx) } })); renderStateLists(); }));
      }
    }
    renderStateLists();
    $("#rp-ss-inv-add")?.addEventListener("click", async () => { const who = $("#rp-ss-inv-who").value; const it = $("#rp-ss-inv-item").value.trim(); if (!it) return; $("#rp-ss-inv-item").value = ""; await saveStoryState(c.id, (s) => ({ ...s, state: { ...s.state, inventory: { ...s.state.inventory, [who]: [...(s.state.inventory[who] || []), it] } } })); renderStateLists(); });
    $("#rp-ss-cond-add")?.addEventListener("click", async () => { const who = $("#rp-ss-cond-who").value; const it = $("#rp-ss-cond-item").value.trim(); if (!it) return; $("#rp-ss-cond-item").value = ""; await saveStoryState(c.id, (s) => ({ ...s, state: { ...s.state, conditions: { ...s.state.conditions, [who]: [...(s.state.conditions[who] || []), it] } } })); renderStateLists(); });
    $("#rp-ss-fact-add")?.addEventListener("click", async () => { const f = $("#rp-ss-fact-txt").value.trim(); if (!f) return; $("#rp-ss-fact-txt").value = ""; await saveStoryState(c.id, (s) => ({ ...s, state: { ...s.state, facts: [...s.state.facts, f] } })); renderStateLists(); });
    $("#rp-sc-save-btn")?.addEventListener("click", async () => { await saveStoryState(c.id, (s) => ({ ...s, scene: { ...s.scene, location: $("#rp-sc-in-loc").value.trim(), time: $("#rp-sc-in-time").value.trim(), date: $("#rp-sc-in-date").value.trim(), weather: $("#rp-sc-in-weather").value.trim() } })); renderBar(); toast("Scene header updated."); });
    $("#rp-sc-skip-3h")?.addEventListener("click", async () => { close(); await performTimeSkip("3 hours"); });
    $("#rp-sc-ev-btn")?.addEventListener("click", async () => { close(); await triggerWorldEvent(""); });
    document.querySelectorAll("[data-promote]").forEach((btn) => btn.addEventListener("click", async () => { const ent = npcEntries.find((e) => e.id === btn.dataset.promote); if (!ent || !uid()) return; const npcName = (ent.comment || "").replace(/^NPC:\s*/i, "") || ent.keys?.[0] || "NPC"; const nowIso = new Date().toISOString(); const { data, error } = await sb.from("rp_characters").insert({ user_id: uid(), name: npcName, description: ent.content || "", personality: "", scenario: "", first_mes: "", created_at: nowIso, updated_at: nowIso }).select().single(); if (error) { toast(error.message, true); return; } S.characters.unshift(data); renderSidebar(); toast("Promoted " + npcName + " to a full character!"); }));
  }

  // ---------- Module API & Lifecycle ----------
  window.LMWRoleplay = {
    activate: async () => {
      S.active = true;
      ensureDom();
      installAutocomplete();
      await loadAll();
      if (!S.active) return;
      renderAll();
      L.jumpToBottom({ instant: true });
      updateSend();
    },
    deactivate: () => {
      stopAutoMode();
      closeToolsSheet();
      closeAutocomplete();
      S.queue = [];
      S.active = false;
      renderQueuePill();
      $("#rp-queue-btn")?.remove();
      const modals = $("#rp-modal-root");
      if (modals) modals.replaceChildren();
      const box = $("#messages");
      if (box) {
        const empty = box.querySelector(":scope > #empty") || savedEmpty;
        box.replaceChildren();
        if (empty) box.appendChild(empty);
      }
      savedEmpty = null;
      S.streamMsgEl = null;
    },
    submit,
    stop: stopGeneration,
    newChat,
    isGenerating: () => S.generating || S.autoRunning,
    canTriggerTurn: () => !!currentChat(),
    onVaultChange: () => { closeToolsSheet(); closeAutocomplete(); renderQueuePill(); if (S.active) renderAll(); },
    queueMessage: (text) => queueUserMessage(text),
    isQueueBusy: () => queueBusy(),
    queuedCount: () => S.queue.length,
    autocompleteOpen: () => AC.open,
    state: S,
    openCharacterModal, openGroupModal, openPersonaModal, openLorebookModal, openStoryModal, openPromptModal, openInspectorModal, openNaturalModal, openStoryModeModal, openCharacterSpaceModal, openStoryStateModal, generateSceneImage, performTimeSkip, triggerWorldEvent,
  };
  window.__startRoleplay = () => { ensureDom(); };
  // Help subtitles: persona
  const HELP_PERSONA = {
    "after=>.rp-modal-body > div > strong~~Your Personas": "Your own characters; tap one to edit it, or Use in Chat to lock it to this story.",
    "#rp-p-name": "The name of your own character; {{user}} is replaced with this name.",
    "#rp-p-pos": "Put your persona with the initial instructions, or insert it into recent chat history.",
    "#rp-p-depth": "For At Depth: how many messages before the end to place your persona.",
    "#rp-p-desc": "Describe your character for the AI, e.g. {{user}} is a visiting ship's doctor.",
    "#rp-p-def": "Use this persona automatically when starting a new story.",
    "#rp-ed-txt": "Changes the currently selected version of this message; other swipes stay unchanged.",
  };
  window.LMWUI?.hints("persona", HELP_PERSONA, "#rp-modal-root");
  // Help subtitles: lorebook
  const HELP_LOREBOOK = {
    "end=>#rp-lb-heading~~~~#rp-lb-sel": "Choose a lorebook, create one, or import and export books as JSON.",
    "#rp-lb-name": "A name for this book; press Save Book Settings to keep your changes.",
    "#rp-lb-scope": "Save to apply everywhere, or only to the current character, chat, or persona.",
    "#rp-lb-bud": "Approximate lore limit per prompt; the first active book's budget is used for all.",
    "end=>#rp-lb-entries-heading~~~~#rp-lb-q, #rp-lb-elist [data-en]": "Search by title, keyword, or content; tap an entry to edit it or untick it to disable it.",
    "after=>.rp-modal-body > div > strong~~Edit Entry": "Change when this entry activates and where its text is added to the prompt.",
    "after=>.rp-modal-body > div > strong~~New Entry": "Create a piece of world information that the AI sees when its trigger matches.",
    "#rp-e-com": "A label to help you find this entry, e.g. Harbor Market; not sent as entry content.",
    "#rp-e-keys": "Any one trigger activates this entry, e.g. harbor, docks, or /ship(s)?/i.",
    "#rp-e-skeys": "Extra comma-separated conditions checked only when Selective is turned on.",
    "#rp-e-logic": "Require some secondary keys (AND ANY), every one (AND ALL), none (NOT ANY), or at least one missing (NOT ALL).",
    "#rp-e-content": "Information sent to the AI when triggered; {{char}} and {{user}} become their names.",
    "#rp-e-pos": "Place before or after character details, examples, or the Author's Note; @Depth inserts into chat history.",
    "#rp-e-ord": "Higher numbers get priority when lore exceeds the budget; constant entries come first.",
    "#rp-e-dep": "For @Depth: messages counted back from the latest one; saved values of 0 become 4.",
    "#rp-e-grp": "Entries with the same group name compete; usually one matching entry is chosen randomly.",
    "#rp-e-prob": "Chance that a triggered entry is included, e.g. 25 means one time in four.",
    "#rp-e-st, #rp-e-cd, #rp-e-dl": "Left to right: turns to stay active, checks to wait before triggering again, and messages required before activation.",
    "#rp-e-const": "Include this entry without needing a keyword match, subject to timing rules.",
    "#rp-e-sel": "Also check the secondary keys before activating this entry.",
    "#rp-e-rx": "Treat all primary and secondary keys as regular expressions, e.g. cat|dog.",
    "#rp-e-prev": "Stop this entry's content from triggering other lore entries.",
    "#rp-e-drec": "Activate only when another lore entry triggers it, not from the chat itself.",
  };
  window.LMWUI?.hints("lorebook", HELP_LOREBOOK, "#rp-modal-root");
  // Help subtitles: author
  const HELP_AUTHOR = {
    "after=>.rp-modal-body > strong~~Author's Note": "A reminder placed near the end of the chat to steer upcoming replies.",
    "#rp-an-txt": "Write a direction for the story, e.g. {{char}} is hiding the key from {{user}}.",
    "#rp-an-dep": "How many messages before the end to insert the note; 0 puts it last.",
    "#rp-an-freq": "Insert every N visible messages; 1 means always and 0 turns it off.",
    "#rp-an-role": "Choose whether the AI receives this note as system, user, or assistant text.",
    "after=>.rp-modal-body > strong~~Rolling Story Summary": "Condense older events so the story remains consistent in long chats.",
    "#rp-sum-txt": "Recap sent with the prompt; edit it to correct anything the summary got wrong.",
    "#rp-sum-auto": "Automatically update the summary after the chosen number of messages.",
    "#rp-sum-ev": "Number of messages between automatic summaries, from 4 to 60.",
    "#rp-sum-pos": "Send the summary with initial instructions, before the chat, or four messages from the end.",
    "after=>.rp-modal-body > strong~~Chat Memory Notes~~#rp-mem-in": "Facts sent to every character in this chat; use Minds for private memories.",
  };
  window.LMWUI?.hints("author", HELP_AUTHOR, "#rp-modal-root");
  // Help subtitles: prompt
  const HELP_PROMPT = {
    "#rp-pr-tpl": "Formats instructions for your model; choose the one that matches how your model expects prompts.",
    "#rp-pr-smp": "Fills the sampling fields with a ready-made set; adjust any value before saving.",
    "#rp-s-temp": "Lower values give more predictable replies; higher values give more varied ones.",
    "#rp-s-topp": "Consider only the most likely words whose combined probability reaches this value.",
    "#rp-s-topk": "Limit each choice to this many likely next tokens; 0 removes the limit.",
    "#rp-s-minp": "Discard tokens less likely than this fraction of the top token's probability.",
    "#rp-s-rep": "Raise above 1 to discourage repeating words; 1 leaves repetition unchanged.",
    "#rp-s-max": "Maximum length of one generated reply, measured in tokens.",
    "#rp-s-stop": "End the reply when the model writes any of these texts, separated by commas.",
    "#rp-s-seed": "Use -1 for varied replies, or a fixed number to make results more repeatable.",
  };
  window.LMWUI?.hints("prompt", HELP_PROMPT, "#rp-modal-root");
  // Help subtitles: natural
  const HELP_NATURAL = {
    "after=>.rp-nat-sec > h4~~1.": "Lets the AI decide which group member would naturally speak next.",
    "after=>.rp-nat-sec > h4~~2.": "Controls how many characters respond to a message when the AI chooses speakers.",
    "after=>.rp-nat-sec > h4~~3.": "Sets who is in the current scene; tick or untick members below.",
    "after=>.rp-nat-sec > h4~~4.": "Keeps each character's knowledge, thoughts, and relationships separate.",
    "after=>.rp-nat-sec > h4~~5.": "Cleans generated replies before they appear in the story.",
    "after=>.rp-nat-sec > h4~~6.": "Controls the typing indicator and pauses between replies.",
    "#rp-nat-smart": "For Natural (rules), also use the AI to choose speakers; Natural (smart) always does.",
    "#rp-nat-multi": "Let several characters respond in sequence, each seeing the replies before theirs.",
    "#rp-nat-maxchain": "Upper limit on characters speaking in one AI-chosen turn.",
    "#rp-nat-noreply": "Allow silence when nobody needs to respond, such as after descriptive narration.",
    "#rp-nat-forceq": "Make at least one character answer whenever you ask a direct question.",
    "#rp-nat-pres-on": "Keep characters quiet after they leave; use /enter and /leave to move them.",
    "#rp-nat-pres-auto": "Let the AI mark characters as entering or leaving based on your latest message.",
    "#rp-nat-pres-join": "When joining all cards, send descriptions only for characters currently present.",
    "before=>.rp-nat-pres-list~~~~.rp-nat-pres": "Tick the members who are present in this scene.",
    "#rp-nat-know": "Send each character only messages they witnessed, such as whispers directed to them.",
    "#rp-nat-gap": "Tell a character that something happened while they were absent, without revealing it.",
    "#rp-nat-thoughts": "Let characters write private thoughts that other characters cannot read.",
    "#rp-nat-rels": "Include each speaking character's own relationship notes when private knowledge is on.",
    "#rp-nat-relsug": "Saves this preference; use the Relationships tab to edit or suggest relationship notes.",
    "#rp-nat-relevery": "Stored interval for automatic relationship suggestions; set between 3 and 50.",
    "#rp-nat-clean": "Turn this on to use the reply cleanup and length options below.",
    "#rp-nat-stop": "Cut off a reply if the character starts writing for you or another character.",
    "#rp-nat-trim": "Remove an unfinished sentence at the end of a generated reply.",
    "#rp-nat-strip": "Remove a leading speaker label, such as Bram: from the character's reply.",
    "#rp-nat-dedup": "Try regenerating once if the reply repeats phrases used recently.",
    "#rp-nat-identity": "If a group reply is written as another character, regenerate it once with a stronger reminder of who is speaking.",
    "#rp-nat-len": "Ask quiet characters for shorter replies and talkative characters for longer ones.",
    "#rp-nat-pace": "Show who is typing and pause briefly between consecutive group replies.",
    "#rp-nat-pmin": "Shortest pause between group replies, in milliseconds; 1000 equals one second.",
    "#rp-nat-pmax": "Longest pause between group replies; longer replies wait closer to this limit.",
    "after=>.rp-nat-sec > h4~~7.": "Lets characters keep talking to each other after a reply, guided by how much the conversation still has going.",
    "#rp-nat-fu": "In group chats, after a character finishes, others may respond, and that can repeat until the talk winds down.",
    "#rp-nat-fuqueue": "When on, a message you queue goes in right after the current reply and the characters stop continuing on their own.",
    "#rp-nat-p1on1": "Also delay replies in chats with a single character.",
    "#rp-nat-sepchats": "Each character gets their own private chat so they work through thoughts alone and can't speak as someone else. Switching chats breaks LM Studio prompt-cache reuse (slower first token); older logs are trimmed by summaries.",
    "#rp-nat-seprevise": "Have each character privately review and polish their draft before posting to the main scene (adds one extra model call per turn).",
    "#rp-nat-sepbudget": "Approximate token budget for a character's private chat before older entries roll into a summary (600–12000).",
    "start=>#rp-nat-pane-relationships": "Record each character's personal view of someone else; press Save to keep changes.",
    "#rp-nat-pane-relationships .r-from": "The character who holds this opinion.",
    "#rp-nat-pane-relationships .r-to": "The person this relationship is about; choose your persona or another character.",
    "#rp-nat-pane-relationships .r-label": "A short description of the feeling, e.g. trusts or rival.",
    "#rp-nat-pane-relationships .r-aff": "Use -100 for strong dislike, 0 for neutral, and 100 for strong affection.",
    "#rp-nat-pane-relationships .r-note": "Extra detail this character remembers, e.g. suspects Rowan hid the key.",
  };
  window.LMWUI?.hints("natural", HELP_NATURAL, "#rp-modal-root");
  // Help subtitles: story
  const HELP_STORY = {
    "#rp-sm-narrator": "Write each turn as one narrator's prose, weaving together setting, actions, and dialogue.",
    "#rp-sm-header": "Show location, time, weather, and presence; use /skip or /scene to change scenes.",
    "#rp-sm-spaces": "Give each character private memories, needs, goals, secrets, and beliefs.",
    "#rp-sm-seed": "Automatically generate starting goals, a secret, and initial inner feelings from the character card.",
    "#rp-sm-autonomy": "Encourage autonomous behavior, voice consistency, show-don't-tell emotions, and less repetition.",
    "#rp-sm-ltrecall": "In long chats where older messages are trimmed out of the prompt, recall the top matching past moments that the speaking character actually witnessed, using lightweight keyword, entity, recency, and importance scoring.",
    "#rp-sm-mature": "Off keeps intimacy and violence non-explicit. When it fits the scene (default) lets characters be explicit and graphic when the scene and their personality lead there. Explicit encourages vivid, direct description in intimate or intense scenes. Characters keep their own temperament, boundaries, and voice in every mode, and sexual content only ever involves adults (18+).",
    "#rp-sm-bgdefault": "Account-wide default model for background tasks (story extraction, memories, goals, seeding, relationships, speaker decisions, follow-ups, summaries, and world events). Every story set to Use default follows this. Loading a model does not select it here.",
    "#rp-sm-bgmodel": "Background model for this story only. Use default follows the account-wide default. Same as chat keeps this story on the chat model even if a default is set. Picking an unloaded model makes LM Studio load it into VRAM.",
    "#rp-sm-director": "Optional behind-the-scenes Plot Director (default Subtle). Every N turns, a light background pass plans tension, pacing beats, and setup/payoff threads as a hidden note without ever overriding character agency. Visible in Author View.",
    "#rp-sm-direv": "How many turns between Plot Director background passes (2–20, default 4).",
    "#rp-sm-veng": "Default TTS voice engine for this story: Built-in (free offline browser speechSynthesis, also used as automatic fallback), Rig voices (lightweight Kokoro-82M on your rig), or Custom voice clone (opt-in F5-TTS).",
    "#rp-sm-vmode": "Choose whether ▶ Play reads the full reply, quoted dialogue only, or splits dialogue (character voice) and narration/actions (narrator voice).",
    "#rp-sm-vnarr": "Kokoro preset voice used for narration and actions when reading mode is set to Dialogue + narrator voice.",
    "#rp-sm-vauto": "Automatically play each new character reply aloud when it finishes.",
    "#rp-sm-vthoughts": "Skip private <thought> monologues when reading replies aloud (on by default).",
    "#rp-sm-ctx": "Prompt context size for this chat. Empty or 0 = Auto: the context length the model is loaded with in LM Studio. A smaller value limits how much history is sent; it can never exceed the loaded length.",
    "#rp-sm-extract": "Run a background model call to update the story from recent messages.",
    "#rp-sm-exn": "Update story state every this many turns; 0 disables automatic extraction.",
    "#rp-sm-memn": "Save character memories every this many turns during extraction; 0 stops saving them.",
    "#rp-sm-goaln": "Update character goals every this many turns during extraction; 0 disables these updates.",
    "#rp-sm-proact": "Let characters act on their own goals without being prompted.",
    "#rp-sm-pchance": "Chance of an unprompted character action, e.g. 0.2 means 20%.",
    "#rp-sm-wchance": "Chance that the world introduces an event, e.g. 0.1 means 10%.",
    "#rp-sm-wevents": "Occasionally introduce weather changes, arrivals, or consequences; /event also triggers one.",
    "#rp-sm-npcs": "Save newly invented side characters to this chat's lorebook for consistency.",
    "#rp-sm-sstate": "Remember inventory, injuries, conditions, and key facts and include them in prompts.",
    "#rp-sm-perc": "Limit whispers to their targets; asleep, unconscious, or distant characters miss events.",
    "#rp-sm-rumor": "Mark information passed between characters as second-hand when it spreads.",
    "#rp-sm-view": "Author View shows all inner details; Character View shows only what your character knows.",
    "#rp-sm-prose-on": "Add the writing rules below to prompts so replies read like a story.",
    "#rp-sm-prose-preset": "Choose a writing style to fill the rules box, which you can then edit.",
    "#rp-sm-prose-txt": "Write your own style rules; use {{char}} and {{user}} to refer to names.",
    "#rp-sm-needs-on": "Track resources and needs for this story and let them influence characters.",
    "parent-before=>#rp-sm-needs-preset~~~~#rp-sm-needs-preset": "Load a preset to replace this story's list, or add a custom need.",
    "before=>#rp-sm-needs-list~~~~#rp-sm-needs-list input, #rp-sm-needs-list select": "Set each item's name, type, and change per hour; Opt makes that item optional.",
  };
  window.LMWUI?.hints("story", HELP_STORY, "#rp-modal-root");
  // Help subtitles: minds
  const HELP_MINDS = {
    "after=>#rp-mind-chars": "Choose a character to view or edit their private mind in this story.",
    "#rp-mind-mood": "This character's current feeling, e.g. uneasy; saved when you leave the field.",
    "#rp-mind-cause": "Short reason why this character feels their current mood.",
    "#rp-mind-want": "What this character wants right now in the current beat.",
    "#rp-mind-baseline": "Natural resting temperament derived from their character card; mood drifts back here over quiet turns.",
    "#rp-mind-intensity": "How strongly they feel their current mood, from 1 (subtle) to 5 (intense).",
    "#rp-mind-lingering": "Emotional aftertaste from an earlier moment that hasn't fully faded yet.",
    "#rp-mind-hiding": "What this character is guarding or holding back right now.",
    "#rp-mind-worries": "Current worries on their mind (separate multiple with semicolons).",
    "#rp-mind-hopes": "What they are hoping for right now (separate with semicolons).",
    "#rp-mind-fears": "Underlying fears shaping their reactions (separate with semicolons).",
    "#rp-mind-desires": "Personal desires pulling at them (separate with semicolons).",
    "#rp-mind-plans": "Private plans or next moves they are quietly working toward.",
    "#rp-mind-perc": "Choose present, absent, asleep, unconscious, or distant to control what they notice.",
    "#rp-mind-mana": "Turn on if this character uses mana in this story.",
    "after=>#rp-mind-body .rp-needs-group[data-group=resource] > .rp-need-grp-hdr~~~~#rp-mind-body .rp-needs-group[data-group=resource] input": "Drag a slider to change a resource; changes save automatically.",
    "after=>#rp-mind-body .rp-needs-group[data-group=need] > .rp-need-grp-hdr~~~~#rp-mind-body .rp-needs-group[data-group=need] input": "Drag a slider higher to make this need more urgent for the character.",
    "after=>#rp-mind-body > strong~~Long-term goals~~#rp-add-lt": "Aims this character pursues across the story, e.g. find the traitor.",
    "after=>#rp-mind-body > strong~~Current scene goals~~#rp-add-st": "What this character wants right now, e.g. leave the room unnoticed.",
    "after=>#rp-mind-body > strong~~Hidden secrets~~#rp-add-sec, #rp-add-sec-risk": "Private facts this character hides; choose how likely each is to slip out.",
    "parent-before=>#rp-add-mem~~~~#rp-add-mem, #rp-add-mem-imp": "Add something only this character remembers; the number sets importance from 0.1 to 1.",
    "after=>#rp-mind-body > strong~~Beliefs~~#rp-add-bel, #rp-add-bel-false": "What this character thinks is true; tick Lie? to mark a belief as possibly false.",
    "after=>#rp-mind-body > strong~~Knowledge files": "What this character has learned about other people, including appearances and past events.",
  };
  window.LMWUI?.hints("minds", HELP_MINDS, "#rp-modal-root");
  // Help subtitles: state
  const HELP_STATE = {
    "after=>#rp-ss-pane-state > strong~~Inventory~~#rp-ss-inv-who, #rp-ss-inv-item": "Choose who carries an item and add it, e.g. brass key; this state is shared.",
    "after=>#rp-ss-pane-state > strong~~Injuries~~#rp-ss-cond-who, #rp-ss-cond-item": "Choose a person and record an injury or condition, e.g. sprained ankle.",
    "after=>#rp-ss-pane-state > strong~~Key Story Facts~~#rp-ss-fact-txt": "Shared facts for the story; the eight most recent are sent to the AI.",
    "#rp-sc-in-loc": "Where the current scene happens, e.g. Silver Comet bridge.",
    "#rp-sc-in-time": "Describe the current time; use /skip if you also want to advance needs.",
    "#rp-sc-in-date": "Write the story's date or day, e.g. Day 2.",
    "#rp-sc-in-weather": "Describe conditions in the scene, e.g. rainy and cold.",
    "start=>#rp-ss-pane-npcs": "Side characters saved for this chat; press Promote to make one a full character.",
  };
  window.LMWUI?.hints("state", HELP_STATE, "#rp-modal-root");
})();

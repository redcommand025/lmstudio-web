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
    lastPrompt: null,
    streamText: "", streamReasoning: "", streamMsgEl: null,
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

  function initials(name) {
    const parts = String(name || "?").trim().split(/\s+/);
    return ((parts[0]?.[0] || "") + (parts[1]?.[0] || parts[0]?.[1] || "")).toUpperCase() || "?";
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
    if (chatId) {
      const { data, error } = await sb.from("rp_messages").select("*").eq("chat_id", chatId).order("seq", { ascending: true }).order("created_at", { ascending: true }).limit(1000);
      if (error) toast("Failed to load messages: " + error.message, true);
      else S.messages = data || [];
    }
    renderAll();
    L.jumpToBottom({ instant: true });
    updateSend();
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
    const row = {
      user_id: uid(), chat_id: c.id, role: fields.role || "user",
      speaker_id: fields.speaker_id || null, speaker_name: fields.speaker_name || "",
      swipes: Array.isArray(fields.swipes) ? fields.swipes : [String(fields.content ?? "")],
      swipe_id: Number(fields.swipe_id) || 0, hidden: !!fields.hidden, pinned: !!fields.pinned,
      is_system: !!fields.is_system, extra: fields.extra || {}, seq, created_at: now, updated_at: now,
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

  function getSamplerConfig(chat) {
    const base = RP().SAMPLER_PRESETS[chat?.sampler_preset || "default"] || RP().SAMPLER_PRESETS.default;
    return { ...base, ...(chat?.sampler_override || {}) };
  }

  // ---------- Prompt Assembly & Generation ----------
  function buildPromptForSpeaker(speakerChar, opts = {}) {
    const c = currentChat();
    const grp = currentGroup();
    const groupMembers = grp ? (grp.members || []).filter((m) => !m.muted).map((m) => byId(S.characters, m.character_id)).filter(Boolean) : [];
    const persona = activePersona();
    const books = getActiveLorebooks();
    const sampler = getSamplerConfig(c);
    const msgs = opts.messagesOverride || S.messages;
    const maxCtx = Number(L.currentModel?.max_context_length) || 8192;
    const built = RP().buildRoleplayPrompt({
      character: speakerChar, group: grp, groupMembers, persona, messages: msgs,
      lorebooks: books, timedState: c?.timed_state || null, authorNote: c?.author_note || null,
      summary: c?.summary || "", summarySettings: c?.summary_settings || null,
      memoryNotes: Array.isArray(c?.memory_notes) ? c.memory_notes : [],
      templatePreset: c?.template_preset || "chat_completion",
      maxContext: maxCtx, maxResponseTokens: sampler.max_tokens || 512,
      mode: opts.mode || "normal", impersonateHint: opts.impersonateHint || "",
    });
    S.lastPrompt = built;
    return { built, sampler };
  }

  async function runGeneration({ speakerChar = null, mode = "normal", swipeMsg = null, continueMsg = null, impersonateHint = "" } = {}) {
    const c = currentChat();
    if (!c) { toast("Select or create a character first.", true); return false; }
    if (S.generating) return false;
    if (!baseUrl()) { openSettings(); toast("Add your rig address first", true); return false; }
    const model = state.model || c.model;
    if (!model) { openModelMenu(); toast("Pick a model first", true); return false; }

    const grp = currentGroup();
    const charsById = new Map(S.characters.map((x) => [x.id, x]));
    let speaker = speakerChar;
    if (!speaker && mode !== "impersonate") {
      if (grp) {
        speaker = RP().pickNextSpeaker(grp, charsById, S.messages);
        if (!speaker) { toast("Manual turn order: tap a character avatar above to pick who speaks next."); return false; }
      } else {
        speaker = currentChar();
      }
    }
    if (!speaker && mode !== "impersonate") { toast("No character available to reply.", true); return false; }

    const messagesOverride = swipeMsg ? S.messages.filter((m) => m.id !== swipeMsg.id) : S.messages;
    const { built, sampler } = buildPromptForSpeaker(speaker || currentChar(), { mode, impersonateHint, messagesOverride });

    S.generating = true;
    S.speakingCharId = speaker?.id || null;
    S.streamText = ""; S.streamReasoning = "";
    renderBar();
    updateSend();

    const persona = activePersona();
    const targetName = mode === "impersonate" ? (persona?.name || "User") : (speaker?.name || "Character");
    const targetAv = mode === "impersonate" ? (persona?.avatar || "") : (speaker?.avatar || "");
    const streamRow = createStreamingRow(targetName, targetAv, mode === "impersonate");
    $("#messages").appendChild(streamRow);
    S.streamMsgEl = streamRow;
    L.followIfAtBottom(true);

    const seq = S.messages.length ? (Math.max(...S.messages.map((m) => Number(m.seq) || 0)) + 1) : 0;
    let finalText = "";
    let savedViaRun = false;

    try {
      if (rigRunsUsable()) {
        const rpMeta = {
          role: mode === "impersonate" ? "user" : "assistant",
          speakerId: mode === "impersonate" ? null : (speaker?.id || null),
          speakerName: targetName, seq,
          ...(swipeMsg ? { swipeMsgId: swipeMsg.id, prevSwipes: swipeMsg.swipes || [RP().activeSwipeText(swipeMsg)] } : {}),
          ...(continueMsg ? { continueMsgId: continueMsg.id, prevSwipes: continueMsg.swipes || [RP().activeSwipeText(continueMsg)], swipeIdx: continueMsg.swipe_id || 0 } : {}),
        };
        const started = await rigApi("/api/runs", {
          method: "POST", timeout: 20000, headers: vaultHeaders(),
          body: JSON.stringify({ kind: "roleplay", convId: c.id, model, messages: built.messages, sampler, rp: rpMeta, session: await sessionPayload() }),
        });
        const runId = started.run?.id || started.id;
        S.activeRunId = runId;
        const res = await consumeRoleplayRun(runId, streamRow);
        finalText = res.content || "";
        if (res.rpmsg) {
          savedViaRun = true;
          if (res.rpmsg.mode === "swipe" && swipeMsg) {
            swipeMsg.swipes = res.rpmsg.swipes; swipeMsg.swipe_id = res.rpmsg.swipe_id;
          } else if (res.rpmsg.mode === "continue" && continueMsg) {
            continueMsg.swipes = res.rpmsg.swipes; continueMsg.swipe_id = res.rpmsg.swipe_id;
          } else if (res.rpmsg.row) {
            if (!byId(S.messages, res.rpmsg.row.id)) S.messages.push(res.rpmsg.row);
          }
        }
      } else {
        finalText = await streamDirectLm(model, built.messages, sampler, streamRow);
      }

      if (!savedViaRun && finalText.trim()) {
        if (swipeMsg) {
          const upd = RP().addSwipe(swipeMsg, finalText);
          await patchRpMessage(swipeMsg.id, { swipes: upd.swipes, swipe_id: upd.swipe_id });
        } else if (continueMsg) {
          const swipes = (continueMsg.swipes || [RP().activeSwipeText(continueMsg)]).slice();
          const idx = Math.max(0, Math.min(swipes.length - 1, Number(continueMsg.swipe_id) || 0));
          swipes[idx] = (swipes[idx] || "") + (swipes[idx] ? " " : "") + finalText;
          await patchRpMessage(continueMsg.id, { swipes });
        } else {
          await insertRpMessage({
            role: mode === "impersonate" ? "user" : "assistant",
            speaker_id: mode === "impersonate" ? null : (speaker?.id || null),
            speaker_name: targetName, content: finalText, extra: { model },
          });
        }
      }

      if (built.lorebookResult?.nextTimedState) {
        await patchChat(c.id, { timed_state: built.lorebookResult.nextTimedState, model });
      }
      const sumCfg = c.summary_settings || { auto: true, every: 12, position: "in_system", depth: 4 };
      const sumCheck = RP().shouldSummarize(S.messages, { summaryUpToId: c.summary_up_to_id, every: sumCfg.every || 12, auto: sumCfg.auto !== false });
      if (sumCheck.needed) {
        runRollingSummary(c, sumCheck.slice, sumCheck.upToId).catch(() => {});
      }
      return true;
    } catch (e) {
      if (e.name !== "AbortError") toast("Generation failed: " + (e.message || e), true);
      return false;
    } finally {
      S.generating = false; S.activeRunId = null; S.abortCtrl = null; S.speakingCharId = null;
      if (S.streamMsgEl) { S.streamMsgEl.remove(); S.streamMsgEl = null; }
      renderMessages();
      renderBar();
      updateSend();
      L.followIfAtBottom(true);
    }
  }

  async function consumeRoleplayRun(runId, streamRow) {
    const ctrl = new AbortController();
    S.abortCtrl = ctrl;
    const res = await fetch(L.rigBase + "/api/runs/" + encodeURIComponent(runId) + "/events", {
      headers: { Authorization: "Bearer " + helperToken(), ...vaultHeaders() },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error("Run stream HTTP " + res.status);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", content = "", reasoning = "", rpmsg = null, errMsg = null;
    while (true) {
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
        const evType = env.type || "";
        const j = env.data || {};
        if (evType === "delta") {
          content += j.content || ""; reasoning += j.reasoning || "";
          paintStreamRow(streamRow, content, reasoning);
        } else if (evType === "rpmsg") { rpmsg = j; }
        else if (evType === "error") { errMsg = j.message || "Generation error"; }
        else if (evType === "end") { if (errMsg) throw new Error(errMsg); return { content: (reasoning ? "<think>" + reasoning + "</think>\n\n" : "") + content, rpmsg }; }
      }
    }
    if (errMsg) throw new Error(errMsg);
    return { content: (reasoning ? "<think>" + reasoning + "</think>\n\n" : "") + content, rpmsg };
  }

  async function streamDirectLm(model, messages, sampler, streamRow) {
    const ctrl = new AbortController();
    S.abortCtrl = ctrl;
    const body = { model, messages, stream: true, temperature: sampler.temperature, top_p: sampler.top_p, max_tokens: sampler.max_tokens };
    if (Array.isArray(sampler.stop) && sampler.stop.length) body.stop = sampler.stop;
    if (Number.isFinite(Number(sampler.seed)) && Number(sampler.seed) >= 0) body.seed = Number(sampler.seed);
    const res = await rigFetch("/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctrl.signal });
    if (!res.ok) throw new Error("LM Studio HTTP " + res.status);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", content = "", reasoning = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const d = line.slice(5).trim(); if (d === "[DONE]") break;
        try {
          const j = JSON.parse(d); const delta = j.choices?.[0]?.delta || {};
          content += delta.content || ""; reasoning += delta.reasoning_content || delta.reasoning || "";
          paintStreamRow(streamRow, content, reasoning);
        } catch {}
      }
    }
    return (reasoning ? "<think>" + reasoning + "</think>\n\n" : "") + content.trim();
  }

  function stopGeneration() {
    stopAutoMode();
    if (S.activeRunId) rigApi("/api/runs/" + encodeURIComponent(S.activeRunId) + "/stop", { method: "POST" }).catch(() => {});
    if (S.abortCtrl) { try { S.abortCtrl.abort(); } catch {} }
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
    const model = state.model || chat.model; if (!model) return;
    const persona = activePersona();
    const ch = currentChar();
    const sumMsgs = RP().buildSummaryMessages(chat.summary || "", slice, { userName: persona?.name || "User", charName: ch?.name || "Character" });
    try {
      const res = await rigFetch("/v1/chat/completions", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, messages: sumMsgs, stream: false, temperature: 0.3, max_tokens: 350 }),
      });
      if (!res.ok) return;
      const j = await res.json();
      const text = stripThink(j.choices?.[0]?.message?.content || "").trim();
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

  // ---------- Submit & Slash Commands ----------
  async function submit(rawText) {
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
      '    <button type="button" class="rp-pill" id="rp-btn-prompt" title="Templates & Sampler Presets">⚙ Prompt</button>',
      '    <button type="button" class="rp-pill" id="rp-btn-inspect" title="Prompt & Lorebook Inspector">🔍 Inspect' + (wiCount ? " (" + wiCount + ")" : "") + '</button>',
      '    <button type="button" class="rp-pill" id="rp-btn-scene" title="Generate scene image with ComfyUI">🎨 Scene</button>',
      '  </div>',
      '</div>',
    ];
    if (grp) {
      const chips = (grp.members || []).map((m) => {
        const mc = byId(S.characters, m.character_id); if (!mc) return "";
        const cls = "rp-member-chip" + (m.muted ? " muted" : "") + (S.speakingCharId === mc.id ? " speaking" : "");
        return '<button type="button" class="' + cls + '" data-speak="' + esc(mc.id) + '" title="Tap to let ' + esc(mc.name) + ' speak next"><span class="rp-chip-av">' + avHtml(mc.avatar, mc.name, mc.sealed) + '</span>' + esc(mc.name) + '</button>';
      }).join("");
      html.push([
        '<div class="rp-bar-row">',
        '  <div class="rp-members">' + chips + '</div>',
        '  <button type="button" class="rp-pill' + (S.autoRunning ? " active" : "") + '" id="rp-btn-auto">' + (S.autoRunning ? "⏹ Stop Auto" : "▶ Auto") + '</button>',
        '  <button type="button" class="rp-pill" id="rp-btn-grp-edit" title="Group settings">⚙ Group</button>',
        '</div>',
      ].join(""));
    }
    bar.innerHTML = html.join("");
    $("#rp-btn-persona")?.addEventListener("click", openPersonaModal);
    $("#rp-btn-lore")?.addEventListener("click", openLorebookModal);
    $("#rp-btn-story")?.addEventListener("click", () => openStoryModal("an"));
    $("#rp-btn-prompt")?.addEventListener("click", openPromptModal);
    $("#rp-btn-inspect")?.addEventListener("click", openInspectorModal);
    $("#rp-btn-scene")?.addEventListener("click", () => generateSceneImage(""));
    $("#rp-btn-auto")?.addEventListener("click", () => { if (S.autoRunning) stopAutoMode(); else startAutoMode(); });
    $("#rp-btn-grp-edit")?.addEventListener("click", () => { if (grp) openGroupModal(grp); });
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
    box.innerHTML = "";
    if (!c) {
      box.innerHTML = '<div class="empty"><div class="logo big">RP</div><h1>Roleplay Studio</h1><p class="muted">Create or import a character card in the sidebar, build a group party, or load a lorebook to start your story.</p><div class="row-btns" style="justify-content:center;margin-top:12px"><button type="button" class="btn primary" id="rp-empty-newchar">＋ New Character</button><button type="button" class="btn" id="rp-empty-imp">⤒ Import V2/V3 Card</button><button type="button" class="btn" id="rp-empty-grp">👥 New Group</button></div></div>';
      $("#rp-empty-newchar")?.addEventListener("click", () => openCharacterModal(null));
      $("#rp-empty-imp")?.addEventListener("click", triggerCardImport);
      $("#rp-empty-grp")?.addEventListener("click", () => openGroupModal(null));
      return;
    }
    if (isLocked()) {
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
      const text = RP().activeSwipeText(m);
      const swipes = Array.isArray(m.swipes) && m.swipes.length ? m.swipes : [text];
      const sIdx = Math.max(0, Math.min(swipes.length - 1, Number(m.swipe_id) || 0));
      const row = document.createElement("div");
      row.className = "rp-msg " + (m.is_system || m.role === "system" ? "system" : m.role) + (m.hidden ? " hidden-ctx" : "") + (m.pinned ? " pinned" : "");
      row.dataset.id = m.id;
      const scenes = Array.isArray(m.extra?.scenes) ? m.extra.scenes : [];
      const scenesHtml = scenes.length ? '<div class="rp-scene-wrap">' + scenes.map((sc) => '<img class="rp-scene-img" src="' + esc(sc.url) + '" alt="Scene" loading="lazy" />').join("") + '</div>' : "";
      const swipeHtml = m.role === "assistant" ? '<span class="rp-swipes"><button type="button" data-act="prev" ' + (sIdx <= 0 ? "disabled" : "") + '>‹</button><span>' + (sIdx + 1) + "/" + swipes.length + '</span><button type="button" data-act="next" ' + (sIdx >= swipes.length - 1 ? "disabled" : "") + '>›</button><button type="button" data-act="regen" title="Generate new swipe">↻</button></span>' : "";
      row.innerHTML = '<div class="rp-msg-av">' + avHtml(av, name, spChar?.sealed) + '</div>' +
        '<div class="rp-msg-main">' +
        '  <div class="rp-msg-head"><span class="rp-msg-name">' + esc(name) + '</span>' + (m.pinned ? '<span class="rp-msg-badge pin">📌 Pinned</span>' : "") + (m.hidden ? '<span class="rp-msg-badge hid">Hidden</span>' : "") + '</div>' +
        '  <div class="rp-msg-body md">' + renderMarkdown(text) + '</div>' + scenesHtml +
        '  <div class="rp-msg-foot">' + swipeHtml +
        '    <button type="button" class="rp-act" data-act="edit">Edit</button>' +
        '    <button type="button" class="rp-act" data-act="branch" title="Fork new branch from here">🔀 Branch</button>' +
        (m.role === "assistant" ? '<button type="button" class="rp-act" data-act="cont">Continue</button>' : "") +
        '    <button type="button" class="rp-act' + (m.pinned ? " on" : "") + '" data-act="pin">' + (m.pinned ? "Unpin" : "Pin") + '</button>' +
        '    <button type="button" class="rp-act" data-act="hide">' + (m.hidden ? "Unhide" : "Hide") + '</button>' +
        '    <button type="button" class="rp-act" data-act="scene" title="Generate scene image">🎨</button>' +
        '    <button type="button" class="rp-act" data-act="del" title="Delete message">🗑</button>' +
        '  </div>' +
        '</div>';
      row.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-act]"); if (!btn) return;
        handleMsgAction(m, btn.dataset.act);
      });
      box.appendChild(row);
    }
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

  // ---------- Character Editor Modal ----------
  function openCharacterModal(ch) {
    const isNew = !ch;
    const c = RP().normalizeCharacter(ch || {});
    let avatarData = c.avatar || "";
    const body = [
      '<div class="rp-av-row"><div class="rp-av-preview" id="rp-ch-avprev">' + avHtml(avatarData, c.name) + '</div>',
      '  <div style="display:flex;gap:8px;flex-wrap:wrap"><label class="btn sm" style="margin:0;cursor:pointer">Upload Avatar<input id="rp-ch-avfile" type="file" accept="image/*" class="hidden" /></label><button type="button" class="btn sm" id="rp-ch-imp">⤒ Import PNG/JSON</button>',
      (!isNew ? '<button type="button" class="btn sm" id="rp-ch-exppng">⤓ Export PNG</button><button type="button" class="btn sm" id="rp-ch-expjson">⤓ Export V3 JSON</button><button type="button" class="btn sm" id="rp-ch-dup">Duplicate</button>' : ""),
      '  </div></div>',
      '<div class="rp-grid-2">',
      '  <label class="rp-field"><span>Name</span><input id="rp-ch-name" type="text" value="' + esc(c.name) + '" /></label>',
      '  <label class="rp-field"><span>Tags (comma-separated)</span><input id="rp-ch-tags" type="text" value="' + esc((c.tags || []).join(", ")) + '" /></label>',
      '</div>',
      '<label class="rp-field"><span>Description</span><textarea id="rp-ch-desc" rows="3">' + esc(c.description) + '</textarea></label>',
      '<div class="rp-grid-2">',
      '  <label class="rp-field"><span>Personality</span><textarea id="rp-ch-pers" rows="2">' + esc(c.personality) + '</textarea></label>',
      '  <label class="rp-field"><span>Scenario</span><textarea id="rp-ch-scen" rows="2">' + esc(c.scenario) + '</textarea></label>',
      '</div>',
      '<label class="rp-field"><span>First Message (Greeting)</span><textarea id="rp-ch-first" rows="3">' + esc(c.first_mes) + '</textarea></label>',
      '<label class="rp-field"><span>Alternate Greetings (separated by ---)</span><textarea id="rp-ch-alt" rows="2">' + esc((c.alternate_greetings || []).join("\n---\n")) + '</textarea></label>',
      '<label class="rp-field"><span>Example Dialogue (&lt;START&gt; blocks)</span><textarea id="rp-ch-ex" rows="2">' + esc(c.mes_example) + '</textarea></label>',
      '<div class="rp-grid-2">',
      '  <label class="rp-field"><span>System Prompt Override</span><textarea id="rp-ch-sys" rows="2">' + esc(c.system_prompt) + '</textarea></label>',
      '  <label class="rp-field"><span>Post-History Instructions</span><textarea id="rp-ch-phi" rows="2">' + esc(c.post_history_instructions) + '</textarea></label>',
      '</div>',
      '<div class="rp-grid-3">',
      '  <label class="rp-field"><span>Depth Prompt</span><input id="rp-ch-dp" type="text" value="' + esc(c.depth_prompt?.prompt || "") + '" /></label>',
      '  <label class="rp-field"><span>Depth</span><input id="rp-ch-dpd" type="number" min="0" max="20" value="' + esc(String(c.depth_prompt?.depth ?? 4)) + '" /></label>',
      '  <label class="rp-field"><span>Talkativeness (0–1)</span><input id="rp-ch-talk" type="number" min="0" max="1" step="0.05" value="' + esc(String(c.talkativeness)) + '" /></label>',
      '</div>',
      '<label class="rp-field"><span>Creator Notes</span><textarea id="rp-ch-notes" rows="2">' + esc(c.creator_notes) + '</textarea></label>',
    ].join("");
    const foot = '<span class="spacer"></span><button type="button" class="btn" id="rp-ch-cancel">Cancel</button><button type="button" class="btn primary" id="rp-ch-save">' + (isNew ? "Create Character" : "Save Changes") + '</button>';
    const { close } = showModal(isNew ? "New Character" : "Edit Character: " + c.name, body, foot);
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
    const g = grp ? { ...grp, members: (grp.members || []).map((m) => ({ ...m })) } : { name: "New Party", members: [], activation_strategy: "natural", auto_delay_ms: 3500, join_mode: "swap", scenario_override: "", allow_self_response: false };
    const renderMembers = () => {
      const box = $("#rp-grp-memlist"); if (!box) return;
      box.innerHTML = S.characters.map((ch) => {
        const mem = g.members.find((m) => m.character_id === ch.id);
        return '<div class="rp-entry-row"><label style="display:flex;align-items:center;gap:8px;flex:1;margin:0;cursor:pointer"><input type="checkbox" data-cid="' + esc(ch.id) + '" ' + (mem ? "checked" : "") + ' /> <strong>' + esc(ch.name) + '</strong></label>' +
          (mem ? '<label style="display:flex;align-items:center;gap:4px;margin:0;font-size:12px"><input type="checkbox" data-mute="' + esc(ch.id) + '" ' + (mem.muted ? "checked" : "") + ' /> Mute</label>' : "") + '</div>';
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
      '<label class="rp-field"><span>Group Name</span><input id="rp-grp-name" type="text" value="' + esc(g.name) + '" /></label>',
      '<div class="rp-grid-3">',
      '  <label class="rp-field"><span>Turn Order</span><select id="rp-grp-strat"><option value="natural">Natural (mentions & talkativeness)</option><option value="list">Round-robin (list)</option><option value="manual">Manual (tap avatar)</option><option value="pooled">Random (pooled)</option></select></label>',
      '  <label class="rp-field"><span>Join Mode</span><select id="rp-grp-join"><option value="swap">Swap active card</option><option value="join">Join all descriptions</option></select></label>',
      '  <label class="rp-field"><span>Auto Delay (ms)</span><input id="rp-grp-delay" type="number" min="800" max="30000" step="200" value="' + esc(String(g.auto_delay_ms || 3500)) + '" /></label>',
      '</div>',
      '<label class="rp-field"><span>Group Scenario Override</span><textarea id="rp-grp-scen" rows="2">' + esc(g.scenario_override || "") + '</textarea></label>',
      '<label class="row-check"><input id="rp-grp-self" type="checkbox" ' + (g.allow_self_response ? "checked" : "") + ' /> Allow character to reply to themselves</label>',
      '<div><strong style="font-size:13px">Members</strong><div id="rp-grp-memlist" class="rp-list-box" style="margin-top:6px"></div></div>',
    ].join("");
    const { close } = showModal(isNew ? "New Group Chat" : "Edit Group: " + g.name, body, '<span class="spacer"></span><button type="button" class="btn" id="rp-grp-cancel">Cancel</button><button type="button" class="btn primary" id="rp-grp-save">Save Group</button>');
    $("#rp-grp-strat").value = g.activation_strategy || "natural";
    $("#rp-grp-join").value = g.join_mode || "swap";
    renderMembers();
    $("#rp-grp-cancel").addEventListener("click", close);
    $("#rp-grp-save").addEventListener("click", async () => {
      const now = new Date().toISOString();
      const payload = {
        user_id: uid(), name: $("#rp-grp-name").value.trim() || "Group", members: g.members,
        activation_strategy: $("#rp-grp-strat").value, join_mode: $("#rp-grp-join").value,
        auto_delay_ms: Math.max(800, Number($("#rp-grp-delay").value) || 3500),
        scenario_override: $("#rp-grp-scen").value, allow_self_response: $("#rp-grp-self").checked, updated_at: now,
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
        Object.assign(grp, data); close(); renderAll(); toast("Group saved");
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
          '<div style="display:flex;gap:8px;align-items:center"><input id="rp-lb-q" type="search" placeholder="Filter entries…" value="' + esc(entrySearch) + '" style="flex:1;padding:6px 10px" /><button type="button" class="btn sm primary" id="rp-lb-adde">＋ Entry</button><button type="button" class="btn sm" id="rp-lb-bulkon">Enable All</button><button type="button" class="btn sm" id="rp-lb-bulkoff">Disable All</button></div>',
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
  function openInspectorModal() {
    const c = currentChat(); if (!c) { toast("Open a story first.", true); return; }
    const grp = currentGroup();
    const firstMember = grp ? (grp.members || []).map((m) => byId(S.characters, m.character_id)).find(Boolean) : currentChar();
    const built = S.lastPrompt || buildPromptForSpeaker(firstMember || {}).built;
    const wi = built.lorebookResult;
    const actHtml = wi.activated.map((a) => '<div class="rp-entry-row"><span class="rp-tag ok">' + esc(a.reason) + '</span><div style="flex:1"><strong>' + esc(a.entry.comment || "(untitled)") + '</strong> <span class="muted">[' + esc(a.bookName) + " · " + esc(a.entry.position) + " · " + a.tokens + ' tok]</span>' + (a.matchedKeys?.length ? '<div class="muted" style="font-size:11.5px">Matched: ' + esc(a.matchedKeys.join(", ")) + '</div>' : "") + '</div></div>').join("") || '<div class="muted small">No lorebook entries activated for this turn.</div>';
    const skippedCount = wi.skippedBudget.length + wi.skippedGroup.length + wi.skippedCooldown.length + wi.skippedDelay.length + wi.skippedProb.length;
    const body = [
      '<div style="display:flex;gap:8px;flex-wrap:wrap">',
      '  <span class="rp-tag">Prompt: ~' + built.promptTokens + " / " + built.maxContext + ' tokens</span>',
      '  <span class="rp-tag ok">Lorebook: ' + wi.activated.length + " active (" + wi.totalTokens + ' tok)</span>',
      (built.trimmedCount ? '<span class="rp-tag warn">Trimmed: ' + built.trimmedCount + ' old msgs</span>' : ""),
      (built.pinnedKept ? '<span class="rp-tag ok">Pinned kept: ' + built.pinnedKept + '</span>' : ""),
      (skippedCount ? '<span class="rp-tag">Skipped WI: ' + skippedCount + '</span>' : ""),
      '</div>',
      '<strong style="font-size:13px">Activated Lorebook Entries</strong>',
      '<div class="rp-list-box">' + actHtml + '</div>',
      '<strong style="font-size:13px">Exact Prompt Sent (' + esc(built.template.name) + ')</strong>',
      '<pre class="rp-pre" id="rp-insp-pre">' + esc(built.formattedText) + '</pre>',
    ].join("");
    const { close } = showModal("Prompt & Lorebook Inspector", body, '<button type="button" class="btn" id="rp-insp-copy">Copy Prompt</button><span class="spacer"></span><button type="button" class="btn primary" id="rp-insp-ok">Close</button>');
    $("#rp-insp-ok").addEventListener("click", close);
    $("#rp-insp-copy").addEventListener("click", () => { copyText(built.formattedText); toast("Prompt copied"); });
  }

  // ---------- Module API & Lifecycle ----------
  window.LMWRoleplay = {
    activate: async () => {
      S.active = true;
      ensureDom();
      await loadAll();
      renderAll();
      L.jumpToBottom({ instant: true });
      updateSend();
    },
    deactivate: () => {
      stopAutoMode();
      S.active = false;
    },
    submit,
    stop: stopGeneration,
    newChat,
    isGenerating: () => S.generating || S.autoRunning,
    canTriggerTurn: () => !!currentChat(),
    onVaultChange: () => { if (S.active) renderAll(); },
    state: S,
    openCharacterModal, openGroupModal, openPersonaModal, openLorebookModal, openStoryModal, openPromptModal, openInspectorModal, generateSceneImage,
  };
  window.__startRoleplay = () => { ensureDom(); };
})();

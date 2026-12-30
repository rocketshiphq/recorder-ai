const element = (tag, className = "", text = "") => {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
};
function button(label, action, style = "") {
  const control = element("button", style, label);
  control.type = "button";
  control.addEventListener("click", action);
  return control;
}
function clock(seconds) {
  const time = Math.floor(seconds);
  return [Math.floor(time / 60), String(time % 60).padStart(2, "0")].join(":");
}

// Preserve the original transcript, including spacing and punctuation. Use
// measured word boundaries only when the entire passage aligns with the text.
export function timedPassages(segments) {
  return segments.flatMap((segment, index) => {
    const { start, end, text } = segment;
    if (!Number.isFinite(start) || start < 0 || typeof text !== "string") return [];
    const tokens = [...text.matchAll(/\S+/gu)];
    if (!tokens.length) return [];
    const duration = Number.isFinite(end) && end > start ? end - start : 0;
    const exact = Array.isArray(segment.words) && segment.words.length === tokens.length && tokens.every(([word], i) => {
      const cue = segment.words[i];
      return cue?.text?.trim() === word && Number.isFinite(cue.start) && Number.isFinite(cue.end)
        && cue.start >= start && cue.end > cue.start && (!i || cue.start >= segment.words[i - 1].start);
    });
    const words = tokens.map(([word], i) => ({
      text: word, offset: tokens[i].index,
      start: exact ? segment.words[i].start : start + duration * i / tokens.length,
      end: exact ? segment.words[i].end : start + duration * (i + 1) / tokens.length,
    }));
    return [{ index, text, speaker: segment.speaker_name, start, end: exact ? words.at(-1).end : start + duration,
      exact, words }];
  }).sort((a, b) => a.start - b.start);
}

function shareURL(key, id) {
  const url = new URL(location.pathname, location.origin);
  url.searchParams.set(key, id);
  return url.href;
}

export function mountPlayback(host, { request, path, title, kind, at = 0, clipID, close, review = false }) {
  const controller = new AbortController();
  const { signal } = controller;
  let media, objectURL, playback, clips = [], busy = false, active, currentRange;
  const header = element("header", "mp-row");
  const heading = element("h2", "", title);
  header.append(heading);
  if (close) header.append(button("Close", close));
  const status = element("p", "mp-status", "Loading recording…");
  status.setAttribute("role", "status");
  const body = element("div", "mp-body");
  host.classList.add("mp");
  host.replaceChildren(header, status, body);
  const api = async (endpoint, payload, method = payload ? "POST" : "GET") => {
    const response = await request(endpoint, { signal, method, body: payload && JSON.stringify(payload) });
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      if (payload?.revision && response.status === 409) throw new Error("The transcript changed. Reopen the recording before editing again.");
      if (payload?.revision && response.status === 422) throw new Error("There isn’t enough meeting content to create a recap.");
      if (payload?.revision && response.status === 413) throw new Error("The corrected transcript is too long.");
      throw new Error(response.status === 403 || response.status === 404
        ? "This recording is unavailable for your account." : error?.error || "Couldn’t complete that request. Try again.");
    }
    return response;
  };
  const json = async (...args) => (await api(...args)).json();
  const report = error => {
    if (!signal.aborted) status.textContent = error.message || "Couldn’t load this recording. Try again.";
  };
  const seek = seconds => {
    media.currentTime = seconds;
    media.play().catch(() => {});
  };
  let expiresAt = 0;
  async function mediaURL() {
    const { url, expires_in } = await json(path + "/artifacts/" + kind);
    const source = new URL(url);
    if (source.protocol !== "https:" || source.host !== "storage.googleapis.com" || source.username || source.password) throw new Error();
    expiresAt = Date.now() + (expires_in || 300) * 1000;
    return source.href;
  }
  async function load() {
    if (clipID) {
      const endpoint = "/clips/" + encodeURIComponent(clipID);
      const { clip } = await json(endpoint);
      heading.textContent = "Meeting clip · " + clock(clip.start) + " – " + clock(clip.end);
      const blob = await (await api(endpoint + "/media")).blob();
      if (signal.aborted) return;
      objectURL = URL.createObjectURL(blob);
      createMedia(clip.kind, objectURL);
      return;
    }
    playback = (await json(path + "/playback")).playback;
    if (signal.aborted) return;
    heading.textContent = playback.title || title;
    kind ||= playback.video_available ? "video" : "audio";
    const source = await mediaURL();
    if (signal.aborted) return;
    createMedia(kind, source);
    createWorkspace();
  }
  function createMedia(type, url) {
    media = element(type === "video" ? "video" : "audio", "nt-player");
    media.setAttribute("aria-label", type === "video" ? "Meeting video" : "Meeting audio");
    media.controls = true;
    media.playsInline = true;
    media.preload = "auto";
    media.addEventListener("loadedmetadata", () => {
      if (at > 0) media.currentTime = Math.min(at, media.duration);
      if (close && !review) media.play().catch(() => {});
    }, { once: true });
    let lastTime = at;
    let playing = !!close && !review;
    media.addEventListener("timeupdate", () => { if (media.currentTime > 0) lastTime = media.currentTime; });
    media.addEventListener("pause", () => { if (!media.error) playing = false; });
    media.addEventListener("error", async () => {
      if (signal.aborted) return;
      if (clipID || Date.now() < expiresAt - 10000) {
        report(new Error("Couldn’t play this recording. Reopen it to try again."));
        return;
      }
      expiresAt = Infinity;
      const resumeTime = media.currentTime || lastTime;
      const rate = media.playbackRate;
      status.textContent = "Refreshing recording…";
      try {
        const source = await mediaURL();
        if (signal.aborted) return;
        media.addEventListener("loadedmetadata", () => {
          media.currentTime = Math.min(resumeTime, media.duration);
          media.playbackRate = rate;
          status.textContent = "";
          if (playing) media.play().catch(() => {});
        }, { once: true });
        media.src = source;
      } catch (error) { report(error); }
    });
    media.addEventListener("play", () => {
      playing = true;
      document.querySelectorAll(".nt-player").forEach(other => { if (other !== media) other.pause(); });
    });
    const stage = element("div", "mp-stage");
    const controls = element("div", "mp-row");
    const speed = element("select");
    speed.setAttribute("aria-label", "Playback speed");
    for (const rate of [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]) speed.add(new Option(rate + "×", rate));
    speed.value = "1";
    speed.onchange = () => { media.defaultPlaybackRate = media.playbackRate = Number(speed.value); };
    controls.append(speed);
    stage.append(media, controls);
    body.append(stage);
    status.textContent = "";
    media.src = url;
  }
  function createWorkspace() {
    const stage = body.firstChild;
    const controls = stage.lastChild;
    const notes = element("div", "mp-notes");
    const transcript = element("section", "mp-transcript");
    transcript.setAttribute("aria-label", "Playback transcript");
    let words = [];
    const hasText = playback.segments?.some(turn => turn.text?.trim() && Number.isFinite(turn.start));
    const silences = playback.silences;
    const canSkip = Array.isArray(silences) ? silences.length : hasText;
    const captions = element("div", "mp-captions");
    const captionToggle = button("Captions", () => {
      captions.hidden = !captions.hidden;
      captionToggle.setAttribute("aria-pressed", String(!captions.hidden));
    });
    const skip = element("input");
    skip.type = "checkbox";
    const skipLabel = element("label");
    skipLabel.append(skip, " Skip silence");
    if (hasText) {
      captionToggle.setAttribute("aria-pressed", "true");
      controls.append(captionToggle);
      stage.insertBefore(captions, controls);
      transcript.append(element("p", "mp-hint", "Word timings are approximate."));
      if (playback.revision) transcript.append(element("p", "mp-hint", "Only you see corrections and regenerated notes. Shared copies stay unchanged."));
    } else transcript.append(element("p", "mp-hint", "No timed transcript available."));
    if (canSkip) {
      if (!Array.isArray(silences)) skipLabel.title = "Skip gaps between transcript passages";
      controls.append(skipLabel);
    }
    const clipBar = element("div", "mp-row mp-selection");
    const range = element("span");
    const create = button("Create clip", async () => {
      const { start, end } = currentRange;
      if (await update("/clips", { start, end })) {
        currentRange = null;
        clipBar.hidden = true;
      }
    });
    const cancel = button("Clear", () => {
      currentRange = null;
      clipBar.hidden = true;
      window.getSelection().removeAllRanges();
    });
    clipBar.append(range, create, cancel);
    clipBar.hidden = true;
    const canClip = playback.can_share && !(kind === "audio" && playback.video_available);
    if (playback.can_share && !canClip) transcript.append(element("p", "mp-hint", "Open the video to create clips."));
    if (canClip && hasText) {
      transcript.append(element("p", "mp-hint", "Select text or use Shift + arrow keys to make a clip of up to 5 minutes."), clipBar);
    }
    let draft = playback, original = false;
    const tools = element("div", "mp-row mp-edit-tools");
    const recap = element("details", "mp-share mp-recap");
    const passageList = element("div", "mp-passages");
    transcript.append(tools, passageList);
    notes.append(recap);
    function renderDraft(index, expand = false) {
      const previousScroll = passageList.scrollTop;
      const edited = Object.keys(draft.edits || {}).length > 0;
      if (!edited) original = false;
      const turns = (draft.segments || []).map((segment, i) => {
        const change = !original && draft.edits?.[i];
        return change ? { ...segment, ...change, words: change.text ? undefined : segment.words } : segment;
      });
      const passages = timedPassages(turns);
      words = passages.flatMap(p => p.words);
      next = focusIndex = 0;
      anchorIndex = active = currentRange = null;
      captions.replaceChildren();
      clipBar.hidden = true;
      passageList.replaceChildren();
      tools.replaceChildren();
      if (draft.revision) {
        if (edited) tools.append(button(original ? "View corrections" : "View original", () => {
          if (busy) return;
          original = !original;
          renderDraft();
          tools.firstChild.focus();
        }));
        if (!original && draft.can_regenerate) tools.append(button("Regenerate private recap", async event => {
          const control = event.currentTarget;
          control.disabled = true;
          if (await saveDraft({ action: "regenerate_recap" })) {
            recap.querySelector("summary").focus();
          } else control.disabled = false;
        }));
        if (edited || draft.private_recap) tools.append(button("Reset to original", () => {
          if (window.confirm("Remove all your transcript corrections and the private recap?")) saveDraft({ action: "reset_transcript" });
        }));
      }
      const summary = !original && draft.private_recap;
      const sources = summary ? summary.action_items : original || !edited ? draft.original_actions : [];
      recap.replaceChildren();
      recap.hidden = !summary && !sources?.length;
      recap.append(element("summary", "", summary ? "Private recap and action items" : "Action item sources"));
      if (summary) recap.append(element("p", "nt-private-text", summary.summary));
      for (const item of sources || []) {
        const row = element("div", "mp-row");
        const stamp = button(clock(item.start), () => seek(item.start), "mp-time");
        stamp.setAttribute("aria-label", "Play evidence at " + clock(item.start));
        row.append(stamp, element("span", "", item.task + " · “" + item.evidence + "”" + (item.exact ? "" : " (passage start)")));
        recap.append(row);
      }
      recap.open = expand;
      for (const passage of passages) drawTurn(passage);
      sync();
      passageList.scrollTop = previousScroll;
      if (index != null) passageList.querySelector('[data-edit="' + index + '"]')?.focus();
    }
    async function saveDraft(change) {
      if (!await update("/playback", { ...change, revision: draft.revision })) return false;
      draft = playback;
      renderDraft(change.index, change.action === "regenerate_recap");
      return true;
    }
    function editTurn(row, passage, trigger) {
      if (busy) return;
      media.pause();
      const { index, speaker, text } = passage;
      const source = draft.segments[index];
      const editor = element("form", "mp-editor");
      const name = element("input");
      name.setAttribute("aria-label", "Speaker name");
      name.placeholder = "Speaker unknown";
      name.value = speaker || "";
      name.maxLength = 120;
      const all = element("input");
      all.type = "checkbox";
      editor.append(name);
      if (source.speaker_turn_count > 1) {
        const label = element("label");
        label.append(all, "Rename across all " + source.speaker_turn_count + " turns for this speaker");
        editor.append(label);
      }
      const area = element("textarea");
      area.setAttribute("aria-label", "Transcript text");
      area.value = text;
      area.maxLength = 50000;
      area.required = true;
      area.rows = 4;
      const save = element("button", "", "Save correction");
      const controls = transcript.querySelectorAll(".mp-edit, .mp-edit-tools button");
      controls.forEach(control => { control.disabled = true; });
      const cancel = button("Cancel", () => {
        editor.remove();
        controls.forEach(control => { control.disabled = false; });
        trigger.hidden = false;
        trigger.focus();
      });
      const actions = element("div", "mp-row");
      actions.append(save, cancel);
      editor.append(area, actions);
      editor.onsubmit = async event => {
        event.preventDefault();
        const change = { action: "correct_turn", index };
        if (area.value.trim() !== text && area.value.trim()) change.text = area.value.trim();
        if (name.value.trim() !== (speaker || "") || all.checked) {
          change.speaker_name = name.value.trim();
          change.all_turns = all.checked;
        }
        if (!area.value.trim() || !("text" in change || "speaker_name" in change)) {
          status.textContent = "Enter a correction and keep the transcript text nonempty.";
          return;
        }
        save.disabled = cancel.disabled = true;
        if (!await saveDraft(change)) save.disabled = cancel.disabled = false;
      };
      trigger.hidden = true;
      row.append(editor);
      area.focus();
      editor.scrollIntoView({ block: "nearest" });
    }
    let focusIndex = 0;
    let anchorIndex = null;
    function focusWord(index, extend) {
      const next = Math.max(0, Math.min(words.length - 1, index));
      if (extend) anchorIndex ??= focusIndex;
      else anchorIndex = null;
      words[next].node.focus();
      if (anchorIndex !== null) {
        const from = words[Math.min(anchorIndex, next)].node;
        const to = words[Math.max(anchorIndex, next)].node;
        window.getSelection().setBaseAndExtent(from, 0, to, 1);
        selectRange();
      }
    }
    function drawTurn(passage) {
      const row = element("div", "mp-turn");
      const stamp = button(clock(passage.start), () => seek(passage.start), "mp-time");
      const line = element("p");
      const { index } = passage;
      if (draft.revision || passage.speaker) {
        const head = element("div", "mp-row mp-turn-head");
        head.append(element("strong", "", passage.speaker || "Speaker unknown"));
        if (!original && draft.edits?.[index]) head.append(element("span", "mp-hint", "Edited"));
        if (!original && draft.revision) {
          const edit = button("Edit", () => editTurn(row, passage, edit), "mp-edit");
          edit.setAttribute("aria-label", "Edit turn at " + clock(passage.start));
          edit.dataset.edit = index;
          head.append(edit);
        }
        row.append(head);
      }
      let offset = 0;
      for (const word of passage.words) {
        line.append(passage.text.slice(offset, word.offset));
        word.node = element("span", "mp-word", word.text);
        word.node.setAttribute("role", "button");
        word.node.tabIndex = word === words[0] ? 0 : -1;
        word.node.onfocus = () => {
          words[focusIndex].node.tabIndex = -1;
          focusIndex = words.indexOf(word);
          word.node.tabIndex = 0;
        };
        word.node.onclick = () => {
          if (window.getSelection()?.isCollapsed) {
            focusWord(words.indexOf(word), false);
            seek(word.start);
          }
        };
        word.node.onkeydown = event => {
          if (event.key === "Enter" || event.key === " ") seek(word.start);
          else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
            focusWord(words.indexOf(word) + (event.key === "ArrowRight" ? 1 : -1), event.shiftKey && canClip);
          } else return;
          event.preventDefault();
        };
        line.append(word.node);
        offset = word.offset + word.text.length;
      }
      line.append(passage.text.slice(offset));
      row.append(stamp, line);
      const alternative = draft.segments[index].caption_alternative;
      if (alternative && alternative !== passage.text) {
        const warning = element("details", "mp-difference");
        warning.append(element("summary", "", "Compare wording"), element("p", "", alternative));
        row.append(warning);
      }
      passageList.append(row);
    }
    const selectRange = () => {
      const selection = window.getSelection();
      if (selection.isCollapsed || !passageList.contains(selection.anchorNode) || !passageList.contains(selection.focusNode)) return;
      const selected = selection.getRangeAt(0);
      const hits = words.filter(word => selected.intersectsNode(word.node));
      if (!hits.length) return;
      const start = hits[0].start;
      const end = hits.at(-1).end;
      currentRange = { start, end };
      clipBar.hidden = false;
      create.disabled = end - start < 0.25 || end - start > 300;
      range.textContent = create.disabled ? "Select between 0.25 seconds and 5 minutes." : clock(start) + " – " + clock(end);
    };
    if (canClip) passageList.addEventListener("pointerup", selectRange);
    let next = 0;
    const sync = () => {
      const time = media.currentTime;
      if (media.seeking || time < (words[next - 1]?.end || 0)) next = 0;
      while (next < words.length && words[next].end <= time) next++;
      const word = words[next];
      if (skip.checked && !media.paused) {
        const target = Array.isArray(silences)
          ? silences.find(gap => gap.start <= time && gap.end > time)?.end
          : (word && word.start - time > 1.5 ? word.start : null);
        if (target > time && target <= media.duration) {
          media.currentTime = target;
          return;
        }
      }
      const current = word?.start <= time ? word : null;
      if (active === current) return;
      active?.node.classList.remove("mp-active");
      active = current;
      captions.replaceChildren();
      if (!active) return;
      active.node.classList.add("mp-active");
      const first = Math.max(0, next - 3);
      for (const item of words.slice(first, first + 7)) {
        captions.append(element("span", item === active ? "mp-active" : "", item.text), " ");
      }
      const bounds = passageList.getBoundingClientRect();
      const wordBounds = active.node.getBoundingClientRect();
      if (!passageList.querySelector(".mp-editor") && window.getSelection().isCollapsed && (wordBounds.top < bounds.top || wordBounds.bottom > bounds.bottom)) {
        passageList.scrollTop += wordBounds.top - bounds.top - bounds.height / 3;
      }
    };
    renderDraft();
    media.addEventListener("timeupdate", sync);
    media.addEventListener("seeked", sync);
    media.addEventListener("play", sync);
    skip.addEventListener("change", sync);
    const list = element("div", "mp-list");
    const form = element("form", "mp-row");
    const comment = element("input");
    comment.placeholder = "Comment at the current time";
    comment.setAttribute("aria-label", "Comment at the current time");
    comment.required = true;
    comment.maxLength = 1000;
    const post = element("button", "", "Comment");
    form.append(comment, post);
    form.onsubmit = async event => {
      event.preventDefault();
      if (comment.value.trim() && await update("/playback", { action: "comment", text: comment.value.trim(), at_ms: Math.round(media.currentTime * 1000) })) comment.value = "";
    };
    controls.append(button("Bookmark", () => update("/playback", { action: "bookmark", at_ms: Math.round(media.currentTime * 1000) })));
    notes.append(form, list);
    stage.append(notes);
    body.append(transcript);
    function renderNotes() {
      const expanded = new Set([...list.querySelectorAll("details[open]")].map(section => section.dataset.id));
      list.replaceChildren();
      const entries = [...(playback.comments || []).map(item => ({ ...item, type: "comment" })),
        ...(playback.bookmarks || []).map(item => ({ ...item, type: "bookmark" }))];
      for (const item of entries.sort((a, b) => a.at_ms - b.at_ms)) {
        const row = element("div", "mp-row");
        row.append(button(clock(item.at_ms / 1000), () => seek(item.at_ms / 1000), "mp-time"),
          element("span", "", item.type === "comment" ? item.by + " · " + item.text : item.text || "Bookmark"));
        if (item.can_delete || item.type === "bookmark") row.append(button("Remove", () =>
          update("/playback", { action: "delete_" + item.type, id: item.id })));
        list.append(row);
      }
      if (!playback.can_share) return;
      list.append(shareEditor("Share recording", playback.shares || [], playback.share_id && shareURL("sharedMeeting", playback.share_id)));
      for (const clip of clips) {
        const row = shareEditor("Clip · " + clock(clip.start) + " – " + clock(clip.end), clip.recipients || [], shareURL("clip", clip.id), clip);
        row.append(button("Delete clip", () => {
          if (window.confirm("Delete this clip and revoke everyone’s access?")) update("/clips/" + clip.id, undefined, "DELETE");
        }));
        list.append(row);
      }
      for (const section of list.querySelectorAll("details")) section.open = expanded.has(section.dataset.id);
    }
    function shareEditor(label, recipients, link, clip) {
      const section = element("details", "mp-share");
      section.dataset.id = clip?.id || "recording";
      section.append(element("summary", "", label), element("p", "mp-hint", clip
        ? "Only accounts with access can open this clip."
        : "Recipients must sign in. Revoking access leaves Drive permissions in place. Previously issued media URLs expire within 5 minutes."));
      const editor = element("form", "mp-row");
      const email = element("input");
      email.type = "email";
      email.placeholder = "Work email";
      email.setAttribute("aria-label", label + " recipient");
      email.required = true;
      editor.append(email, element("button", "", "Grant access"));
      const change = (address, remove) => clip
        ? update("/clips/" + clip.id + "/share", { action: remove ? "revoke" : "share", email: address })
        : update("/playback", { action: remove ? "revoke" : "share", email: address });
      editor.onsubmit = event => { event.preventDefault(); change(email.value.trim().toLowerCase(), false); };
      section.append(editor);
      for (const address of recipients) {
        const row = element("div", "mp-row");
        row.append(element("span", "", address), button("Revoke", () => change(address, true)));
        section.append(row);
      }
      if (link) {
        const copy = button("Copy link", async () => {
          try { await navigator.clipboard.writeText(link); status.textContent = "Link copied."; }
          catch { status.textContent = "Select and copy the link below."; }
        });
        const url = element("input");
        url.readOnly = true;
        url.value = link;
        url.setAttribute("aria-label", label + " link");
        url.onclick = () => url.select();
        section.append(url, copy);
      }
      return section;
    }
    async function update(endpoint, payload, method) {
      if (busy) return false;
      busy = true;
      status.textContent = payload?.action === "regenerate_recap" ? "Regenerating private recap and action items…" : "Saving…";
      try {
        const response = await api(endpoint.startsWith("/clips/") ? endpoint : path + endpoint, payload, method);
        if (signal.aborted) return false;
        if (method === "DELETE") clips = clips.filter(clip => endpoint !== "/clips/" + clip.id);
        else {
          const result = await response.json();
          if (result.playback) playback = result.playback;
          if (result.clip) clips = [...clips.filter(clip => clip.id !== result.clip.id), result.clip];
        }
        renderNotes();
        if (endpoint === "/clips") {
          const section = list.lastElementChild;
          section.open = true;
          section.querySelector("input").focus();
        }
        status.textContent = "Saved.";
        return true;
      } catch (error) { report(error); return false; }
      finally { busy = false; }
    }
    renderNotes();
    if (playback.can_share) json(path + "/clips").then(result => {
      if (signal.aborted) return;
      clips = result.clips;
      renderNotes();
    }).catch(report);
  }
  load().catch(report);
  return () => {
    controller.abort();
    if (media) { media.pause(); media.removeAttribute("src"); media.load(); }
    if (objectURL) URL.revokeObjectURL(objectURL);
    host.replaceChildren();
  };
}

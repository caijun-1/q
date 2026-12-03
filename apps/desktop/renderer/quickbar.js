(() => {
  const input = document.getElementById("qbInput");
  const chipBar = document.getElementById("qbChipBar");
  const clipChip = document.getElementById("qbClipChip");
  const body = document.getElementById("qbBody");
  const copyBtn = document.getElementById("qbCopy");
  const promoteBtn = document.getElementById("qbPromote");

  let clipText = "";
  let attachClip = false;
  let activeTurnId = "";
  let answerText = "";
  let lastPrompt = "";

  function renderClip() {
    if (!clipText) {
      chipBar.hidden = true;
      return;
    }
    chipBar.hidden = false;
    const preview = clipText.replace(/\s+/g, " ").slice(0, 32);
    clipChip.textContent = attachClip
      ? `✓ @剪贴板 (${clipText.length}字): ${preview}${clipText.length > 32 ? "…" : ""}`
      : `+ 附带剪贴板 (${clipText.length}字)`;
    clipChip.classList.toggle("off", !attachClip);
  }

  clipChip.addEventListener("click", () => {
    attachClip = !attachClip;
    renderClip();
    input.focus();
  });

  window.fusion.onQuickBarShown((data) => {
    clipText = typeof data?.clipboardText === "string" ? data.clipboardText : "";
    attachClip = Boolean(clipText);
    renderClip();
    input.focus();
    input.select();
  });

  window.fusion.onLine((line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!activeTurnId) return;
    if (msg.method === "turn/delta" && msg.params?.turnId === activeTurnId) {
      answerText += msg.params.text || "";
      body.textContent = answerText;
      copyBtn.disabled = !answerText;
      body.scrollTop = body.scrollHeight;
    } else if (msg.method === "turn/done" && msg.params?.turnId === activeTurnId) {
      if (!answerText && msg.params?.finalText) {
        answerText = msg.params.finalText;
        body.textContent = answerText;
      }
      copyBtn.disabled = !answerText;
    } else if (msg.method === "turn/error" && msg.params?.turnId === activeTurnId) {
      body.textContent = `出错：${msg.params?.message || "未知错误"}`;
    }
  });

  async function sendQuickPrompt() {
    const raw = input.value.trim();
    if (!raw) return;
    const full = attachClip && clipText ? `${raw}\n\n[剪贴板上下文]\n${clipText}` : raw;
    lastPrompt = full;
    answerText = "";
    copyBtn.disabled = true;
    body.textContent = "思考中…";
    try {
      const res = await window.fusion.rpc("turn/start", { input: full, approvalPolicy: "ask" });
      activeTurnId = res?.turnId || "";
    } catch (err) {
      body.textContent = `发送失败：${err?.message || err}`;
    }
  }

  async function promote() {
    const raw = input.value.trim();
    const prompt = lastPrompt || (attachClip && clipText && raw ? `${raw}\n\n[剪贴板上下文]\n${clipText}` : raw);
    await window.fusion.promoteFromQuickBar({
      prompt,
      answer: answerText,
    });
  }

  copyBtn.addEventListener("click", async () => {
    if (!answerText) return;
    await window.fusion.copyText(answerText);
    copyBtn.textContent = "已复制";
    setTimeout(() => {
      copyBtn.textContent = "复制";
    }, 1200);
  });

  promoteBtn.addEventListener("click", () => void promote());

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      void window.fusion.hideQuickBar();
    } else if (e.key === "Tab" && clipText) {
      e.preventDefault();
      attachClip = !attachClip;
      renderClip();
    } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void promote();
    } else if (e.key === "Enter" && !e.shiftKey && document.activeElement === input) {
      e.preventDefault();
      void sendQuickPrompt();
    }
  });
})();

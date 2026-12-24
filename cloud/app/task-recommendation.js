import { api, app, openSheet } from "/app/core.js";
import { h, icon } from "/app/render.js";
import { harnessLogo } from "/app/harness-logos.js";

const workflows = {
  discuss: ["Read-only", "Discuss the task without editing files."],
  execute: ["One agent", "Start work directly with one agent."],
  plan: ["Plan", "Plan how to split the work across agents."],
};

// The suggestion belongs to this draft. Only Apply puts it on a launch,
// and only the normal Send button can start the task.
export function taskRecommendation(ws, composer, taskModel) {
  const { textarea } = composer;
  const chip = h('<button type="button" class="tool-chip recommend-chip" hidden></button>');
  taskModel.el.after(chip);
  let active = false;
  let launch;
  let sheet;

  function reset() {
    sheet?.close();
    if (launch) taskModel.forTask(null);
    launch = undefined;
    chip.classList.remove("on");
    chip.innerHTML = icon("spark") + "Recommend";
    chip.title = "Get a model and workflow suggestion from Gemini";
    chip.removeAttribute("aria-label");
  }
  function update(show = active) {
    active = show;
    const text = textarea.value.trim();
    chip.hidden = !active || !app.store.state.home?.taskRecommendations || !text || /^[$/]/.test(text);
    if (chip.hidden && (launch || sheet)) reset();
  }
  const changed = () => {
    if (launch || sheet) reset();
    update();
  };
  reset();
  textarea.addEventListener("input", changed);
  new MutationObserver(changed).observe(composer.el.querySelector(".att-tray"), { childList: true });

  chip.onclick = () => {
    if (launch) {
      reset();
      textarea.focus();
      return;
    }
    const text = textarea.value.trim();
    const current = openSheet({ title: "Recommend a setup", className: "recommend-sheet" });
    sheet = current;
    const { dlg, body, close } = current;
    const controller = new AbortController();
    dlg.addEventListener("close", () => {
      controller.abort();
      if (sheet === current) sheet = null;
    });
    const note = h('<div role="status">Gemini will receive a redacted copy of your draft to suggest a model and workflow. Attachments stay here.</div>');
    const action = h('<button type="button" class="btn primary block">Ask Gemini</button>');
    body.append(note, action);
    action.onclick = async () => {
      action.disabled = true;
      action.textContent = "Asking Gemini…";
      try {
        const { model, route } = await api("/api/app/recommend-task", {
          method: "POST", body: { workspace: ws, text }, signal: controller.signal,
        });
        if (!dlg.open) return;
        if (!model && !route) {
          note.textContent = "No clear recommendation. Your current settings are unchanged.";
          action.textContent = "Close";
          action.onclick = close;
          return;
        }
        const [name, detail] = route === null ? ["This task", "Use the standard workflow."] : workflows[route];
        const choice = h('<div class="recommend-choice"><strong></strong><span></span></div>');
        const heading = choice.querySelector("strong");
        if (model) heading.innerHTML = harnessLogo(model.backend);
        heading.append(model?.label || "Current model");
        choice.querySelector("span").textContent = detail;
        body.prepend(choice);
        note.textContent = "Only this draft will use the suggestion. Editing the draft clears it.";
        action.textContent = "Use for this task";
        action.onclick = () => {
          if (!chip.isConnected || chip.hidden || text !== textarea.value.trim()) return close();
          launch = model ? { backend: model.backend, model: model.model, route } : { route };
          if (model) taskModel.forTask(model);
          chip.classList.add("on");
          chip.innerHTML = name + icon("x");
          chip.title = "Clear recommendation for this task";
          chip.setAttribute("aria-label", name + ". " + chip.title);
          close();
          textarea.focus();
        };
      } catch (err) {
        if (!dlg.open) return;
        note.textContent = err.message;
        action.textContent = "Ask again";
      } finally {
        action.disabled = false;
      }
    };
  };
  return { reset, update, get launch() { return launch; } };
}

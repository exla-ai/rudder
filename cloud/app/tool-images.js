// A tool's image belongs to the step that produced it. Move the same preview
// between the collapsed group and that step as the user opens and closes it.
import { apiBlob, PLATFORM } from "/app/core.js";
import { h, icon } from "/app/render.js";

export function toolImages(ws, run) {
  const previews = new Map();
  let observer, viewer;
  function preview(image, name, key) {
    if (previews.has(key)) return previews.get(key);
    const button = h(`<button type="button" class="tool-image" aria-haspopup="dialog">
      <span class="spin"></span><img alt="" decoding="async" hidden>
      <span class="ti-expand">${icon("expand")}</span>
    </button>`);
    const img = button.querySelector("img"), status = button.querySelector(".spin");
    const label = `Image from ${name || "tool"}`;
    img.alt = label;
    button.setAttribute("aria-label", label);
    if (image.width && image.height) button.style.setProperty("--ratio", image.width / image.height);
    let request, blob, url;

    function release() {
      request?.abort();
      request = blob = null;
      if (url) URL.revokeObjectURL(url);
      url = null;
      img.hidden = true;
      img.removeAttribute("src");
      button.disabled = false;
    }
    async function load() {
      const controller = new AbortController();
      request = controller;
      button.disabled = true;
      button.removeAttribute("title");
      button.setAttribute("aria-label", `Loading ${label}`);
      status.className = "spin";
      status.textContent = "";
      status.hidden = false;
      try {
        const params = new URLSearchParams({ workspace: ws, run, image: image.id });
        const bytes = await apiBlob(`/api/app/transcript/image?${params}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        img.src = url = URL.createObjectURL(bytes);
        await img.decode();
        if (controller.signal.aborted) return;
        blob = bytes;
        status.hidden = true;
        img.hidden = false;
        button.setAttribute("aria-label", `Expand ${label}`);
      } catch (err) {
        if (controller.signal.aborted) return;
        release();
        status.className = "ti-retry";
        status.textContent = "Retry image";
        button.title = err.message;
        button.setAttribute("aria-label", "Image unavailable. Retry");
      }
      button.disabled = false;
    }
    button.onclick = () => {
      if (!blob) { void load(); return; }
      const dialog = openImage(blob, img);
      viewer = dialog;
      dialog.addEventListener("close", () => { if (viewer === dialog) viewer = null; });
    };
    // Keep decoded images and their object URLs only around the viewport.
    // The frame's aspect ratio is independent of loading and scroll position.
    button.nearby = (near) => {
      if (!near) release();
      else if (!request) void load();
    };
    previews.set(key, button);
    observer ??= new IntersectionObserver((entries) => {
      for (const entry of entries) entry.target.nearby(entry.isIntersecting && entry.target.isConnected);
    }, { rootMargin: "480px 0px" });
    observer.observe(button);
    return button;
  }

  function paint(box, messages) {
    if (!messages.some((m) => m.tool?.images?.length) && !box._gallery) return;
    const buttons = messages.flatMap(({ id, tool }) =>
      (tool?.images || []).map((image, i) => preview(image, tool.name, JSON.stringify([id, i, image.id]))));
    if (!buttons.length) {
      box._gallery?.remove();
      box._gallery = null;
      return;
    }
    if (!box._gallery) box.append(box._gallery = h('<div class="tool-images"></div>'));
    const gallery = box._gallery;
    if (gallery.childElementCount !== buttons.length || buttons.some((b, i) => b !== gallery.children[i])) {
      gallery.replaceChildren(...buttons);
    }
  }

  // Prune only after reconcile: a single tool may just have joined a group.
  function prune(container) {
    for (const [key, button] of previews) {
      if (container?.contains(button)) continue;
      observer.unobserve(button);
      button.nearby(false);
      previews.delete(key);
    }
  }
  return { paint, prune, destroy() { viewer?.close(); observer?.disconnect(); prune(); } };
}

function openImage(blob, source) {
  const url = URL.createObjectURL(blob);
  const { naturalWidth: width, naturalHeight: height } = source;
  const name = `rudder-image.${blob.type.split("/")[1]}`;
  const dialog = h(`<dialog class="ti-view" aria-label="Image preview">
    <div class="ti-controls">
      <span class="ti-size">${width} × ${height}</span>
      <button type="button" class="icon-btn ti-minus" aria-label="Zoom out" title="Zoom out">−</button>
      <button type="button" class="ti-scale" aria-label="Fit to screen" title="Fit to screen"></button>
      <button type="button" class="icon-btn ti-plus" aria-label="Zoom in" title="Zoom in">${icon("plus")}</button>
      <a class="icon-btn ti-save" aria-label="Download image" title="Download image">${icon("download")}</a>
      <button type="button" class="icon-btn ti-close" aria-label="Close preview" title="Close" autofocus>${icon("x")}</button>
    </div>
    <div class="ti-stage" tabindex="0"><img draggable="false" alt=""></div>
    <div role="alert" hidden></div>
  </dialog>`);
  const $ = (selector) => dialog.querySelector(selector);
  const stage = $(".ti-stage"), img = $("img"), minus = $(".ti-minus"), plus = $(".ti-plus");
  img.src = url;
  img.alt = source.alt;
  const download = $(".ti-save");
  download.href = url;
  download.download = name;
  // iOS presents Save Image and Save to Files from the system share sheet.
  if (PLATFORM === "ios") download.onclick = async (e) => {
    e.preventDefault();
    try { await navigator.share({ files: [new File([blob], name, { type: blob.type })] }); }
    catch (error) {
      if (error.name === "AbortError") return;
      const alert = $('[role="alert"]');
      alert.textContent = "Could not open the share sheet.";
      alert.hidden = false;
    }
  };

  // Keep the selected point of the image in place when zoom changes.
  let scale = 1, fit = 1;
  function zoom(next, x = stage.clientWidth / 2, y = stage.clientHeight / 2) {
    const dx = (stage.scrollLeft + x - img.offsetLeft) / scale;
    const dy = (stage.scrollTop + y - img.offsetTop) / scale;
    scale = Math.max(fit, Math.min(4, next));
    img.style.width = `${width * scale}px`;
    img.style.height = `${height * scale}px`;
    img.style.cursor = scale === fit ? "zoom-in" : "grab";
    stage.scrollLeft = img.offsetLeft + dx * scale - x;
    stage.scrollTop = img.offsetTop + dy * scale - y;
    $(".ti-scale").textContent = `${Math.round(scale * 100)}%`;
    minus.disabled = scale === fit;
    plus.disabled = scale === 4;
  }
  function resize() {
    if (!stage.clientWidth || !stage.clientHeight) return;
    const fitted = scale === fit;
    fit = Math.min(1, stage.clientWidth / width, stage.clientHeight / height);
    zoom(fitted ? fit : scale);
  }
  // Touch and trackpads scroll the viewport directly. A mouse can grab
  // a zoomed image without a drag ending in a click that zooms back out.
  let dragged = false;
  img.onpointerdown = (e) => {
    dragged = false;
    if (scale === fit || e.pointerType !== "mouse" || e.button !== 0) return;
    const left = stage.scrollLeft, top = stage.scrollTop;
    img.setPointerCapture(e.pointerId);
    img.onpointermove = (move) => {
      const dx = move.clientX - e.clientX, dy = move.clientY - e.clientY;
      if (!dragged && Math.hypot(dx, dy) < 4) return;
      dragged = true;
      img.style.cursor = "grabbing";
      stage.scrollTo(left - dx, top - dy);
    };
    img.onlostpointercapture = () => {
      img.onpointermove = null;
      img.style.cursor = scale === fit ? "zoom-in" : "grab";
    };
  };
  img.onclick = (e) => {
    if (dragged) return;
    const rect = stage.getBoundingClientRect();
    zoom(scale === fit ? (fit < 1 ? 1 : 2) : fit, e.clientX - rect.left, e.clientY - rect.top);
  };
  minus.onclick = () => zoom(scale / 1.5);
  plus.onclick = () => zoom(scale * 1.5);
  $(".ti-scale").onclick = () => zoom(fit);
  $(".ti-close").onclick = () => dialog.close();
  stage.onclick = (e) => { if (e.target === stage) dialog.close(); };
  dialog.onkeydown = (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "+" || e.key === "=") plus.click();
    if (e.key === "-") minus.click();
    if (e.key === "0") zoom(fit);
  };
  const observer = new ResizeObserver(resize);
  dialog.onclose = () => {
    observer.disconnect();
    URL.revokeObjectURL(url);
    dialog.remove();
  };
  document.body.append(dialog);
  dialog.showModal();
  resize();
  observer.observe(stage);
  return dialog;
}

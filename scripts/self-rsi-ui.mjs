const SETTLE_MS = 8_000;

/** Inspect the app once it shows a signed-in or signed-out screen. The shell
 * mounts before account state loads, so a fixed wait can read it too early. */
export async function inspectRudderPage(page, settleMs = SETTLE_MS) {
  const deadline = Date.now() + settleMs;
  let view = await inspectOnce(page);
  while (view.state === "unknown" && Date.now() < deadline) {
    await page.waitForTimeout(250);
    view = await inspectOnce(page);
  }
  // The shell stayed up without reaching either account screen.
  if (view.state === "unknown" && !view.issues.length) view.issues.push("account_state_unresolved");
  return view;
}

function inspectOnce(page) {
  return page.evaluate(() => {
    const main = document.querySelector("main#view");
    const visible = (element) => {
      if (!element || element.closest('[aria-hidden="true"]')) return false;
      if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      const { width, height } = element.getBoundingClientRect();
      return width > 0 && height > 0;
    };
    const mainVisible = visible(main) && Array.from(main.children).some(visible);
    const issues = [];
    if (!mainVisible) issues.push("main_not_visible");

    // The shell mounts before sign-in is resolved. HomeScreen adds this
    // button only after account state loads, on desktop and mobile alike.
    let state = "unknown";
    if (mainVisible) {
      if (visible(main.querySelector(".signin"))) state = "signed-out";
      else if (visible(main.querySelector(".projects-sec .add-slot > .ghost-add"))) state = "authenticated";
    }

    // Inspect the page and app viewport. Code blocks, tab strips and other
    // intentional nested scroll panes can be wider than their own containers.
    const root = document.documentElement;
    if (root.scrollWidth - root.clientWidth > 1 || (mainVisible && main.scrollWidth - main.clientWidth > 1)) {
      issues.push("horizontal_overflow");
    }
    return { state, issues };
  });
}

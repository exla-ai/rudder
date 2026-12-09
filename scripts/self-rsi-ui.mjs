export async function inspectRudderPage(page) {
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

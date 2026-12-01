(function () {
  document.querySelectorAll("[data-copy]").forEach(function (btn) {
    var idle = btn.textContent.trim();
    btn.addEventListener("click", function () {
      var val = btn.getAttribute("data-copy-value") || "";
      if (!val) {
        var target = document.getElementById(btn.getAttribute("data-copy"));
        if (target) val = target.textContent.replace(/^\$\s*/, "").trim();
      }
      if (!val || !navigator.clipboard) return;
      navigator.clipboard.writeText(val).then(function () {
        btn.textContent = "Copied";
        setTimeout(function () { btn.textContent = idle; }, 1400);
      }).catch(function () {
        btn.textContent = "Cmd+C";
        setTimeout(function () { btn.textContent = idle; }, 1400);
      });
    });
  });
})();

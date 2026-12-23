(() => {
  const root = document.documentElement;
  const params = new URLSearchParams(location.search);
  const themes = ["system", "latte", "frappe"];
  const systemTheme = matchMedia("(prefers-color-scheme: dark)");
  let theme = "system";
  let accent = null;
  const requestedTheme = params.get("tallyline_theme");
  const requestedAccent = params.get("tallyline_accent");
  const hasRequestedAppearance = themes.includes(requestedTheme) &&
    (requestedAccent === "default" || /^#[0-9a-fA-F]{6}$/.test(requestedAccent || ""));

  try {
    if (hasRequestedAppearance) {
      localStorage.setItem("tallyline.theme", requestedTheme);
      if (requestedAccent === "default") localStorage.removeItem("tallyline.accent");
      else localStorage.setItem("tallyline.accent", requestedAccent);
    }
    const savedTheme = localStorage.getItem("tallyline.theme");
    const savedAccent = localStorage.getItem("tallyline.accent");
    if (themes.includes(savedTheme)) theme = savedTheme;
    if (/^#[0-9a-fA-F]{6}$/.test(savedAccent || "")) accent = savedAccent;
  } catch (error) {
    console.warn("Could not save Keycloak appearance preferences.", error);
  }
  if (hasRequestedAppearance) {
    theme = requestedTheme;
    accent = requestedAccent === "default" ? null : requestedAccent;
  }

  function applyAppearance() {
    if (theme === "system") delete root.dataset.tallylineTheme;
    else root.dataset.tallylineTheme = theme;
    if (accent) root.style.setProperty("--accent", accent);
    else root.style.removeProperty("--accent");
    const dark = theme === "frappe" || (theme === "system" && systemTheme.matches);
    if (root.classList.contains("pf-v5-theme-dark") !== dark) root.classList.toggle("pf-v5-theme-dark", dark);
  }

  applyAppearance();
  systemTheme.addEventListener("change", applyAppearance);
  new MutationObserver(applyAppearance).observe(root, { attributes: true, attributeFilter: ["class"] });
  document.addEventListener("DOMContentLoaded", () => {
    if (!document.body?.dataset.pageId?.startsWith("login-")) return;
    try { sessionStorage.removeItem("tallyline.gravatar"); }
    catch (error) { console.warn("Could not clear the account avatar for this tab.", error); }
  });
})();

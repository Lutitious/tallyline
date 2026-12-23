(() => {
  "use strict";

  const UK_PARTIES = [
    ["Labour", "#e84747"], ["Conservative", "#368bd5"],
    ["Liberal Democrats", "#efa935"], ["Green Party", "#61bb61"],
    ["Reform UK", "#28b7bf"], ["Scottish National Party (SNP)", "#e3d25b"],
    ["Plaid Cymru", "#60b8a4"], ["Democratic Unionist Party (DUP)", "#cf6559"],
    ["Sinn Féin", "#4b9d65"], ["Alliance Party", "#e3c842"],
    ["Ulster Unionist Party (UUP)", "#79a9dd"], ["Social Democratic and Labour Party (SDLP)", "#75b774"],
    ["Traditional Unionist Voice (TUV)", "#4777ac"], ["Independent", "#a48fc7"]
  ];
  const DEFAULT_PARTIES = new Set(["Labour", "Conservative", "Liberal Democrats", "Green Party", "Reform UK", "Independent"]);
  const LEGACY_KEY = "tallyline.counts.v1";
  const ADMIN_SESSION_KEY = "tallyline.adminSession";
  const THEME_KEY = "tallyline.theme";
  const ACCENT_KEY = "tallyline.accent";
  const screen = document.querySelector("#screen");
  const modalRoot = document.querySelector("#modal-root");
  const breadcrumb = document.querySelector("#breadcrumb-current");
  const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
  const preferences = {
    theme: ["system", "latte", "frappe"].includes(localStorage.getItem(THEME_KEY)) ? localStorage.getItem(THEME_KEY) : "system",
    accent: /^#[0-9a-fA-F]{6}$/.test(localStorage.getItem(ACCENT_KEY) || "") ? localStorage.getItem(ACCENT_KEY) : null
  };
  let state = { view: "home", token: null, role: null, instance: null, boxId: null, volunteer: "", undo: [], busy: false };
  let noticeTimer;
  let mutationQueue = Promise.resolve();
  let pendingMutations = 0;
  let formBusy = false;
  let revision = 0;
  let refreshing = false;
  let finishingBox = false;
  let tallyError = "";
  let failedTaps = 0;
  let tallyPartyOrder = [];
  let keycloak = null;
  let accountInstances = [];
  let accountMenuOpen = false;
  let accountAvatarUrl = "";
  let accountAvatarHash = "";
  let gravatarUnavailable = false;
  let authError = "";

  function applyPreferences() {
    const theme = preferences.theme === "system" ? (systemTheme.matches ? "frappe" : "latte") : preferences.theme;
    const accent = preferences.accent || (theme === "frappe" ? "#ca9ee6" : "#8839ef");
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.setProperty("--accent", accent);
    document.documentElement.style.setProperty("--accent-foreground", theme === "frappe" ? "#232634" : "#ffffff");
    document.querySelector('meta[name="theme-color"]').content = theme === "frappe" ? "#303446" : "#eff1f5";
    const accentInput = document.querySelector("#accent-color");
    const accentValue = document.querySelector("#accent-value");
    if (accentInput) accentInput.value = accent;
    if (accentValue) accentValue.textContent = accent.toUpperCase();
  }

  applyPreferences();
  systemTheme.addEventListener("change", () => {
    if (preferences.theme === "system") applyPreferences();
  });

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  }

  function number(value) {
    return new Intl.NumberFormat("en-GB").format(value);
  }

  function notice(message) {
    const element = document.querySelector("#toast");
    element.textContent = message;
    element.classList.add("visible");
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => element.classList.remove("visible"), 4000);
  }

  async function api(path, body, token = state.token, instanceId = state.instance?.id) {
    const headers = {};
    if (token === "admin") {
      if (!keycloak?.authenticated) throw new Error("Sign in as an admin first.");
      try {
        await keycloak.updateToken(30);
      } catch (error) {
        throw new Error("Admin sign-in expired. Sign in again.");
      }
      token = keycloak.token;
      if (instanceId) headers["X-Instance-ID"] = instanceId;
    }
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response;
    try {
      response = await fetch(path, {
        method: body === undefined ? "GET" : "POST",
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
    } catch (error) {
      throw new Error("Cannot reach the Tallyline server. Check your connection.");
    }
    let result;
    try {
      result = await response.json();
    } catch (error) {
      throw new Error(`The server returned an invalid response (${response.status}).`);
    }
    if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
    return result;
  }

  async function loadAccountInstances() {
    const result = await api("/api/admin/instances", undefined, "admin", null);
    accountInstances = result.instances;
  }

  function accountClaims() {
    return keycloak?.authenticated ? keycloak.tokenParsed || {} : {};
  }

  function accountInitials(claims) {
    const label = [claims.name, claims.preferred_username, claims.email]
      .find((value) => typeof value === "string" && value.trim()) || "?";
    return label.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase() || "?";
  }

  async function createGravatarUrl() {
    const email = accountClaims().email;
    if (typeof email !== "string" || !email.trim() || !globalThis.crypto?.subtle) return;
    try {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email.trim().toLowerCase()));
      const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      accountAvatarHash = hash;
      accountAvatarUrl = `https://gravatar.com/avatar/${hash}?s=96&d=identicon`;
    } catch (error) {
      console.warn("Could not create the Gravatar image URL.", error);
    }
  }

  function accountAvatarMarkup(claims, large = false) {
    const initials = esc(accountInitials(claims));
    const useGravatar = accountAvatarUrl && !gravatarUnavailable;
    return `<span class="account-avatar${large ? " account-avatar-large" : ""}">
      ${useGravatar ? `<img class="account-avatar-image" src="${esc(accountAvatarUrl)}" alt="" referrerpolicy="no-referrer">` : ""}
      <span class="account-avatar-fallback" aria-hidden="true" ${useGravatar ? "hidden" : ""}>${initials}</span>
    </span>`;
  }

  function renderAccountMenu(claims) {
    const name = claims.name || claims.preferred_username || "Account";
    const username = claims.preferred_username;
    const email = claims.email;
    return `<div class="account-menu-identity">${accountAvatarMarkup(claims, true)}<div class="account-menu-details">
        <strong>${esc(name)}</strong>
        ${username ? `<span>@${esc(username)}</span>` : ""}
        ${email ? `<span>${esc(email)}</span>` : ""}
      </div></div>
      <div class="account-menu-divider"></div>
      <div class="account-menu-actions"><button data-action="settings">⚙ <span>Settings</span></button>
        ${keycloak?.authenticated ? `<button data-action="manage-account">↗ <span>Manage account</span></button><button data-action="logout">⇥ <span>Sign out</span></button>` : `<button data-action="login">↗ <span>Sign in / sign up</span></button>`}
      </div>`;
  }

  function keycloakAppearanceUrl(url) {
    const target = new URL(url);
    target.searchParams.set("tallyline_theme", preferences.theme);
    target.searchParams.set("tallyline_accent", preferences.accent || "default");
    return target;
  }

  async function signIn(createAfter = false) {
    if (!keycloak) throw new Error(authError || "Admin sign-in is not ready yet.");
    if (createAfter) sessionStorage.setItem("tallyline.createAfterLogin", "1");
    sessionStorage.setItem(ADMIN_SESSION_KEY, "1");
    const target = keycloakAppearanceUrl(await keycloak.createLoginUrl({ redirectUri: `${location.origin}${location.pathname}` }));
    window.location.assign(target.href);
  }

  function openModal(title, content, kicker = "TALLYLINE") {
    modalRoot.innerHTML = `<div class="modal-backdrop"><section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
      <header class="modal-header"><div><div class="eyebrow">${esc(kicker)}</div><h2 id="modal-title">${esc(title)}</h2></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></header>
      <div class="modal-body">${content}</div></section></div>`;
    modalRoot.querySelector(".modal-backdrop").addEventListener("click", (event) => {
      if (event.target === event.currentTarget) closeModal();
    });
    modalRoot.querySelector("input, select, button")?.focus();
  }

  function closeModal() {
    modalRoot.innerHTML = "";
  }

  function showFormError(form, error) {
    const target = form.querySelector(".error-text");
    if (target) target.textContent = error.message;
    else notice(error.message);
  }

  function createForm() {
    const parties = UK_PARTIES.map(([name, color]) => `<label class="party-option">
      <input type="checkbox" class="preset-party" value="${esc(name)}" data-color="${color}" ${DEFAULT_PARTIES.has(name) ? "checked" : ""}>
      <span class="party-swatch" style="--party-color:${color}"></span><span>${esc(name)}</span>
    </label>`).join("");
    openModal("Create an instance", `<form id="create-form">
      <div class="form-grid">
        <div class="form-field"><label class="field-label" for="instance-name">Instance name</label><input id="instance-name" class="field-input" required maxlength="70" placeholder="e.g. Riverside Ward"></div>
        <div class="form-field"><label class="field-label" for="contest-name">Contest (optional)</label><input id="contest-name" class="field-input" maxlength="70" placeholder="e.g. Local council election"></div>
      </div>
      <div class="form-section-title">Parties or candidates <span>SELECT AT LEAST 2</span></div>
      <div class="party-picker">${parties}</div>
      <div id="custom-parties"></div><button class="add-row" type="button" data-action="add-party">+ Add a custom party or candidate</button>
      <p class="form-note">Choose only those standing in this contest. Your signed-in account will administer this instance.</p>
      <p class="error-text" role="alert"></p>
      <div class="modal-footer"><button class="button button-quiet" type="button" data-action="close-modal">Cancel</button><button class="button button-primary" type="submit">Create instance →</button></div>
    </form>`, "NEW INSTANCE");
  }

  function joinForm() {
    openModal("Join an instance", `<form id="join-form">
      <label class="field-label" for="join-link">Volunteer link</label><input id="join-link" class="field-input" required placeholder="Paste the link from your admin">
      <p class="form-note">Open the link directly, or paste it here. The link gives access to the count, so only share it with trusted volunteers.</p>
      <p class="error-text" role="alert"></p><div class="modal-footer"><button class="button button-quiet" type="button" data-action="close-modal">Cancel</button><button class="button button-primary" type="submit">Join instance →</button></div>
    </form>`, "VOLUNTEER ACCESS");
  }

  function partyOrderForm() {
    const parties = state.instance.parties;
    openModal("Rearrange parties", `<form id="party-order-form" data-original="${parties.map((party) => party.id).join(",")}">
      <p class="form-note" id="party-order-instructions">Drag the handles to move parties. Counters already in a box keep their current order until they open another box.</p>
      <ol class="party-order-list">${parties.map((party) => `<li class="party-order-row" data-party-id="${party.id}">
        <button type="button" class="party-drag-handle" aria-label="Reorder ${esc(party.name)}" aria-describedby="party-order-instructions" aria-keyshortcuts="ArrowUp ArrowDown" title="Drag to reorder">⋮⋮</button>
        <span class="party-order-name"><span class="party-swatch" style="--party-color:${esc(party.color)}"></span>${esc(party.name)}</span>
        </li>`).join("")}</ol>
      <p class="order-status" role="status" aria-live="polite"></p>
      <p class="error-text" role="alert"></p>
      <div class="modal-footer"><button class="button button-quiet" type="button" data-action="close-modal">Cancel</button><button class="button button-primary" type="submit">Save order</button></div>
    </form>`, "INSTANCE ADMIN");
    enablePartyDragging(modalRoot.querySelector(".party-order-list"));
  }

  function announcePartyOrder(row) {
    const rows = [...row.parentElement.children];
    const index = rows.indexOf(row);
    document.querySelector(".order-status").textContent = `${row.querySelector(".party-order-name").textContent.trim()} moved to position ${index + 1} of ${rows.length}.`;
  }

  function enablePartyDragging(list) {
    const modal = list.closest(".modal");
    let drag = null;
    let scrollFrame = null;

    function moveAtPointer() {
      const target = [...list.children].find((item) => {
        if (item === drag.row) return false;
        const bounds = item.getBoundingClientRect();
        return drag.y < bounds.top + bounds.height / 2;
      });
      if (target) list.insertBefore(drag.row, target);
      else list.appendChild(drag.row);
    }

    function scrollWhileDragging() {
      scrollFrame = null;
      if (!drag?.moved) return;
      const bounds = modal.getBoundingClientRect();
      const direction = drag.y < bounds.top + 48 ? -1 : drag.y > bounds.bottom - 48 ? 1 : 0;
      if (!direction) return;
      const previous = modal.scrollTop;
      modal.scrollTop += direction * 12;
      if (modal.scrollTop !== previous) {
        moveAtPointer();
        scrollFrame = requestAnimationFrame(scrollWhileDragging);
      }
    }

    list.addEventListener("pointerdown", (event) => {
      const handle = event.target.closest(".party-drag-handle");
      if (!handle || drag || !event.isPrimary || event.button !== 0 || formBusy) return;
      drag = { row: handle.closest(".party-order-row"), pointerId: event.pointerId,
        startY: event.clientY, y: event.clientY, moved: false, original: [...list.children] };
      list.setPointerCapture(event.pointerId);
      event.preventDefault();
    });

    list.addEventListener("keydown", (event) => {
      const handle = event.target.closest(".party-drag-handle");
      if (!handle || drag || formBusy || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      const row = handle.closest(".party-order-row");
      const movingUp = event.key === "ArrowUp";
      const neighbour = movingUp ? row.previousElementSibling : row.nextElementSibling;
      if (!neighbour) return;
      if (movingUp) list.insertBefore(row, neighbour);
      else list.insertBefore(neighbour, row);
      handle.focus({ preventScroll: true });
      handle.scrollIntoView({ block: "nearest" });
      announcePartyOrder(row);
    });

    list.addEventListener("pointermove", (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      drag.y = event.clientY;
      if (!drag.moved && Math.abs(drag.y - drag.startY) >= 4) {
        drag.moved = true;
        drag.row.classList.add("dragging");
      }
      if (!drag.moved) return;
      moveAtPointer();
      if (scrollFrame === null) scrollFrame = requestAnimationFrame(scrollWhileDragging);
    });

    function endDrag(event, cancelled) {
      if (!drag || event.pointerId !== drag.pointerId) return;
      if (scrollFrame !== null) cancelAnimationFrame(scrollFrame);
      scrollFrame = null;
      drag.row.classList.remove("dragging");
      if (cancelled) drag.original.forEach((row) => list.appendChild(row));
      if (drag.moved && !cancelled) announcePartyOrder(drag.row);
      drag = null;
    }

    list.addEventListener("pointerup", (event) => endDrag(event, false));
    list.addEventListener("pointercancel", (event) => endDrag(event, true));
    list.addEventListener("lostpointercapture", (event) => endDrag(event, true));
  }

  function renderNav() {
    document.querySelector("#count-nav").innerHTML = accountInstances.map((item) => `<button class="count-nav-item" data-action="select-instance" data-id="${esc(item.id)}"><span class="mini-dot"></span><span>${esc(item.name)}</span></button>`).join("");
    breadcrumb.textContent = state.view === "settings" ? "Settings" : state.instance?.name || "Home";
    const claims = accountClaims();
    const trigger = document.querySelector("#account-trigger");
    trigger.setAttribute("aria-label", keycloak?.authenticated ? `Account menu for ${claims.name || claims.preferred_username || claims.email || "signed-in account"}` : "Account menu");
    trigger.setAttribute("aria-expanded", String(accountMenuOpen));
    trigger.innerHTML = accountAvatarMarkup(claims);
    const menu = document.querySelector("#account-menu");
    menu.hidden = !accountMenuOpen;
    menu.innerHTML = accountMenuOpen ? renderAccountMenu(claims) : "";
  }

  function renderSettings() {
    const claims = keycloak?.tokenParsed || {};
    const accent = document.documentElement.style.getPropertyValue("--accent");
    const accountDetails = [
      ["Name", claims.name],
      ["Username", claims.preferred_username],
      ["Email", claims.email]
    ].filter(([, value]) => value);
    screen.innerHTML = `<div class="page-heading"><div><div class="eyebrow">PREFERENCES</div><h1>Settings</h1><p class="subheading">Personalize your workspace and manage your account.</p></div></div>
      <section class="panel settings-panel"><div class="panel-heading"><div><h2>Appearance</h2><p class="settings-description">Choose a Catppuccin theme. Your preference is saved in this browser.</p></div></div>
        <div class="theme-options" role="group" aria-label="Color theme">
          <button class="theme-option" data-action="set-theme" data-theme="system" aria-pressed="${preferences.theme === "system"}">
            <span class="theme-preview theme-preview-system" aria-hidden="true"><i></i><i></i><i></i></span>
            <span class="theme-option-copy"><strong>System</strong><span>Follow browser theme</span></span>
            <span class="theme-option-check" aria-hidden="true">${preferences.theme === "system" ? "✓" : ""}</span>
          </button>
          <button class="theme-option" data-action="set-theme" data-theme="latte" aria-pressed="${preferences.theme === "latte"}">
            <span class="theme-preview theme-preview-latte" aria-hidden="true"><i></i><i></i><i></i></span>
            <span class="theme-option-copy"><strong>Catppuccin Latte</strong><span>Light</span></span>
            <span class="theme-option-check" aria-hidden="true">${preferences.theme === "latte" ? "✓" : ""}</span>
          </button>
          <button class="theme-option" data-action="set-theme" data-theme="frappe" aria-pressed="${preferences.theme === "frappe"}">
            <span class="theme-preview theme-preview-frappe" aria-hidden="true"><i></i><i></i><i></i></span>
            <span class="theme-option-copy"><strong>Catppuccin Frappé</strong><span>Dark</span></span>
            <span class="theme-option-check" aria-hidden="true">${preferences.theme === "frappe" ? "✓" : ""}</span>
          </button>
        </div>
        <div class="accent-setting"><div><strong>Accent colour</strong><p class="settings-description">Used for buttons, links and highlights.</p></div>
          <label class="accent-picker"><span class="sr-only">Choose accent colour</span><input id="accent-color" type="color" value="${esc(accent)}" aria-label="Choose accent colour"><span id="accent-value">${esc(accent.toUpperCase())}</span></label>
        </div>
      </section>
      <section class="panel settings-panel"><div class="panel-heading"><div><h2>Account</h2><p class="settings-description">Manage your Keycloak profile, password and sign-in options.</p></div></div>
        ${keycloak?.authenticated ? `<dl class="account-details">${accountDetails.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("") || "<div><dt>Status</dt><dd>Signed in</dd></div>"}</dl>
          <div class="settings-actions"><button class="button button-primary" data-action="manage-account">Manage Keycloak account</button><button class="button button-quiet" data-action="logout">Sign out</button></div>`
          : `<p class="account-logged-out">You are not signed in. Sign in or create a Keycloak account to manage your instances.</p><button class="button button-primary" data-action="login">Sign in / sign up</button>`}
      </section>`;
  }

  function setTheme(theme) {
    if (!["system", "latte", "frappe"].includes(theme)) throw new Error("Choose a supported color theme.");
    localStorage.setItem(THEME_KEY, theme);
    preferences.theme = theme;
    applyPreferences();
    render();
  }

  function setAccent(color) {
    if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw new Error("Choose a valid accent colour.");
    localStorage.setItem(ACCENT_KEY, color);
    preferences.accent = color;
    applyPreferences();
  }

  function renderHome() {
    const legacy = localStorage.getItem(LEGACY_KEY);
    const instances = accountInstances;
    screen.innerHTML = `<div class="home-hero">
      <div class="eyebrow">TALLYLINE</div>
      <h1>Election count workspace</h1>
      <p>Set up a count, invite volunteers and record tallies by ballot box.</p>
      <div class="home-actions"><button class="button button-primary" data-action="new-count">Create an instance</button><button class="button button-secondary" data-action="open-join">Join with a link</button></div>
    </div>
    <div class="home-lower"><div><h2>Admin access</h2><p>${keycloak?.authenticated ? "Signed in. Your instances are shown below." : "Create a Keycloak account or sign in. Volunteers only need their link."}</p></div><button class="button button-quiet" data-action="${keycloak?.authenticated ? "logout" : "login"}">${keycloak?.authenticated ? "Admin sign out" : "Sign in / sign up"}</button></div>
    ${instances.length ? `<div class="recent-grid">${instances.map((item) => `<button class="recent-card" data-action="select-instance" data-id="${esc(item.id)}"><span><span class="mini-dot"></span> ${esc(item.name)}</span><span>Open →</span></button>`).join("")}</div>` : ""}
    ${authError ? `<p class="error-text" role="alert">${esc(authError)}</p>` : ""}
    ${legacy ? `<div class="legacy-note">Found counts from the previous browser-only version. They have not been changed or automatically imported. <button class="inline-link" data-action="export-legacy">Download a JSON backup ↓</button></div>` : ""}`;
  }

  function tallyTotal(box) {
    return Object.values(box.totals).reduce((sum, value) => sum + value, 0);
  }

  function boxTotalLabel(box) {
    const count = tallyTotal(box);
    return `${number(count)} ${count === 1 ? "vote" : "votes"} in this box`;
  }

  function totals(instance) {
    return instance.parties.map((party) => instance.boxes.reduce((sum, box) => sum + (box.totals[party.id] || 0), 0));
  }

  function renderDashboard() {
    const instance = state.instance;
    const votes = totals(instance);
    const total = votes.reduce((sum, value) => sum + value, 0);
    const maximum = Math.max(...votes);
    const leaders = instance.parties.filter((_, index) => votes[index] === maximum);
    const leader = !total ? "—" : leaders.length > 1 ? "Tie" : leaders[0].name;
    const done = instance.boxes.filter((box) => box.completed).length;
    const resultRows = instance.parties.map((party, index) => {
      const pct = total ? votes[index] / total * 100 : 0;
      return `<div class="result-row"><div class="party-name" style="--party-color:${esc(party.color)}">${esc(party.name)}</div>
        <div class="bar-track"><div class="bar-fill" style="--share:${pct}%;--party-color:${esc(party.color)}"></div></div>
        <div class="party-pct">${pct.toFixed(1)}%</div><div class="party-votes">${number(votes[index])}</div></div>`;
    }).join("");
    const boxRows = instance.boxes.map((box) => `<div class="box-group">
      <div class="box-group-header"><div><strong>Box ${esc(box.number)}</strong> <span class="box-district">${esc(box.district || "")}</span></div>
        <div class="box-group-meta"><span>${number(tallyTotal(box))} votes</span><span class="box-status ${box.completed ? "done" : ""}">${box.completed ? "Counted" : "In progress"}</span>
        ${state.role === "admin" && box.completed ? `<button class="inline-link" data-action="reopen-box" data-id="${box.id}">Reopen</button>` : ""}</div></div>
      <div class="box-party-list">${instance.parties.map((party) => `<span><i style="background:${esc(party.color)}"></i>${esc(party.name)} <strong>${number(box.totals[party.id] || 0)}</strong></span>`).join("")}</div>
    </div>`).join("");
    screen.innerHTML = `<div class="page-heading"><div><div class="eyebrow">${esc(instance.contest || "ELECTION COUNT")}</div><h1>${esc(instance.name)}</h1><p class="subheading">A shared picture of your count, box by box.</p></div>
      <div class="header-badges"><span class="live-label">LIVE COUNT</span><span class="role-badge">${state.role === "admin" ? "ADMIN" : "VOLUNTEER"}</span></div></div>
    <div class="dashboard-actions"><button class="button button-primary" data-action="start-tally">＋ Record tallies</button>
      ${state.role === "admin" ? `<button class="button button-secondary" data-action="share">↗ Share instance</button><button class="button button-quiet" data-action="party-order">Rearrange parties</button><button class="button button-quiet" data-action="logout">Admin sign out</button>` : ""}
      <button class="button button-quiet" data-action="export">Download CSV ↓</button></div>
    <div class="stats-grid">
      <div class="stat-card"><div class="stat-label">Total votes recorded</div><div class="stat-value">${number(total)}</div><div class="stat-hint">Across all ballot boxes</div></div>
      <div class="stat-card"><div class="stat-label">Ballot boxes counted</div><div class="stat-value">${done}<span style="color:var(--faint)"> / ${instance.boxes.length}</span></div><div class="stat-hint">Boxes marked as complete</div></div>
      <div class="stat-card"><div class="stat-label">Current leader</div><div class="stat-value green" style="font-size:17px">${esc(leader)}</div><div class="stat-hint">${total ? `${(maximum / total * 100).toFixed(1)}% of tallied votes` : "Waiting for tallies"}</div></div>
      <div class="stat-card"><div class="stat-label">Parties or candidates</div><div class="stat-value">${instance.parties.length}</div><div class="stat-hint">In this instance</div></div>
    </div>
    <div class="dashboard-grid"><section class="panel"><div class="panel-heading"><h2>Vote share</h2><span class="panel-meta">TALLIED VOTES · ${number(total)}</span></div><div class="result-list">${resultRows}</div></section>
    <section class="panel projection-card"><div class="panel-heading"><h2>Count snapshot</h2><span class="panel-meta">LIVE</span></div><div class="projection-kicker">${total ? "CURRENT LEADER" : "AWAITING TALLIES"}</div><div class="leader-name">${esc(total ? leader : "No leader yet")}</div><div class="leader-margin">${number(done)} of ${number(instance.boxes.length)} boxes counted</div><p class="projection-note">These are observed tallies, not an official result or a forecast of uncounted boxes.</p></section></div>
    <section class="panel box-panel"><div class="panel-heading"><h2>Results by box</h2><span class="panel-meta">${number(instance.boxes.length)} BOXES</span></div>
      ${boxRows || '<div class="box-empty">No boxes yet. Start recording to enter a box number.</div>'}</section>
    <div class="footer-row"><span>Updates automatically every few seconds · Saved on your server</span></div>`;
  }

  function renderTally() {
    const box = state.instance.boxes.find((item) => item.id === state.boxId);
    if (box?.completed) {
      state.boxId = null;
      state.undo = [];
      notice("This box was marked counted. Select another box.");
    }
    if (!state.boxId) {
      const openBoxes = state.instance.boxes.filter((item) => !item.completed);
      screen.innerHTML = `<div class="volunteer-wrap"><div class="volunteer-top"><div><div class="eyebrow">VOLUNTEER TALLY</div><h1>${esc(state.instance.name)}</h1><p class="volunteer-person">Choose an open box or enter a new box number.</p></div><button class="button button-quiet" data-action="dashboard">← Dashboard</button></div>
      <section class="panel volunteer-card"><form id="box-form">
        <label class="field-label" for="volunteer-name">Your name</label><input id="volunteer-name" class="field-input" required maxlength="50" value="${esc(state.volunteer)}" placeholder="Your name">
        <label class="field-label field-spaced" for="box-number">Box number</label><input id="box-number" class="field-input" required maxlength="40" placeholder="e.g. 47" list="known-boxes" autocomplete="off">
        <datalist id="known-boxes">${state.instance.boxes.filter((item) => !item.completed).map((item) => `<option value="${esc(item.number)}"></option>`).join("")}</datalist>
        <label class="field-label field-spaced" for="box-district">Polling district (optional, for a new box)</label><input id="box-district" class="field-input" maxlength="60" placeholder="e.g. Central">
        <p class="form-note">Several people can count the same box. Make sure each person records different ballot papers.</p>
        ${openBoxes.length ? `<div class="existing-boxes"><div class="field-label">Open boxes</div><div class="box-choices">${openBoxes.map((item) => `<button type="button" class="box-choice" data-action="choose-box" data-number="${esc(item.number)}">Box ${esc(item.number)}${item.district ? ` · ${esc(item.district)}` : ""}<span>${number(tallyTotal(item))} recorded</span></button>`).join("")}</div></div>` : ""}
        <p class="error-text" role="alert"></p>
        ${tallyError ? `<div class="tally-error" role="alert"><span>${esc(tallyError)}</span><button type="button" class="inline-link" data-action="dismiss-tally-error">Dismiss</button></div>` : ""}
        <div class="modal-footer"><button class="button button-primary" type="submit">Open box →</button></div>
      </form></section></div>`;
      return;
    }
    const tallyParties = tallyPartyOrder.map((id) => state.instance.parties.find((party) => party.id === id)).filter(Boolean);
    const orderChanged = tallyPartyOrder.join(",") !== state.instance.parties.map((party) => party.id).join(",");
    screen.innerHTML = `<div class="volunteer-wrap"><div class="volunteer-top"><div><div class="eyebrow">VOLUNTEER TALLY</div><h1>Box ${esc(box.number)}</h1><p class="volunteer-person">${esc(state.instance.name)} · Counting as <strong>${esc(state.volunteer)}</strong></p></div><button class="button button-quiet" data-action="dashboard">← Dashboard</button></div>
      <section class="panel volunteer-card"><div class="panel-heading"><h2>Tap once for each vote</h2><button class="inline-link" data-action="change-box">Change box</button></div>
      <p class="shared-hint">The totals below include everyone counting this box. Record only the ballot papers assigned to you.</p>
      <p class="order-notice" id="order-notice" role="status" ${orderChanged ? "" : "hidden"}>The party order has changed. Your buttons will stay in this order until you open a box again.</p>
      <div class="tally-buttons">${tallyParties.map((party) => `<button type="button" class="tally-row" data-action="vote" data-id="${party.id}" aria-label="Add one vote for ${esc(party.name)}" aria-describedby="tally-total-${party.id}"><span class="tally-party" style="--party-color:${esc(party.color)}">${esc(party.name)}</span><span class="tally-count" id="tally-total-${party.id}" data-total="${party.id}">${number(box.totals[party.id] || 0)}</span><span class="tally-add" aria-hidden="true">+</span></button>`).join("")}</div>
      <div class="volunteer-actions"><button class="button button-quiet" data-action="undo" ${state.undo.length ? "" : "disabled"}>Undo my last tap</button><span class="volunteer-hint" id="box-total">${boxTotalLabel(box)}</span></div>
      <div class="tally-error" role="alert" ${tallyError ? "" : "hidden"}><span>${esc(tallyError)}</span><button type="button" class="inline-link" data-action="dismiss-tally-error">Dismiss</button></div>
      <div class="volunteer-complete"><span class="volunteer-hint">Check with the other counters before finishing this box.</span><button class="button button-secondary" data-action="finish-box">Mark box counted</button></div></section></div>`;
  }

  function render() {
    renderNav();
    if (state.view === "home") renderHome();
    else if (state.view === "dashboard") renderDashboard();
    else if (state.view === "settings") renderSettings();
    else renderTally();
  }

  function download(name, content, type) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportCsv() {
    const instance = state.instance;
    const rows = [["Box number", "District", "Status", ...instance.parties.map((party) => party.name), "Total"]];
    for (const box of instance.boxes) rows.push([box.number, box.district, box.completed ? "Counted" : "In progress", ...instance.parties.map((party) => box.totals[party.id] || 0), tallyTotal(box)]);
    const csv = rows.map((row) => row.map((field) => {
      let value = String(field ?? "");
      if (/^[\t\r\n ]*[=+\-@]/.test(value)) value = `'${value}`;
      return `"${value.replaceAll('"', '""')}"`;
    }).join(",")).join("\r\n");
    download("tallyline-boxes.csv", csv, "text/csv;charset=utf-8");
    notice("CSV downloaded.");
  }

  async function copy(value) {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value);
        notice("Copied to clipboard.");
        return;
      } catch (error) {
        console.error("Clipboard unavailable.", error);
      }
    }
    notice("Copy the selected link manually.");
    const field = modalRoot.querySelector("#share-link");
    field?.select();
  }

  function volunteerLink(token) {
    return `${location.origin}${location.pathname}#join=${encodeURIComponent(token)}`;
  }

  async function shareModal() {
    const qr = await api("/api/admin/qr", { baseUrl: `${location.origin}${location.pathname}` });
    const link = volunteerLink(qr.volunteerToken);
    openModal("Share this instance", `<label class="field-label" for="share-link">Volunteer link</label><input id="share-link" class="field-input" readonly value="${esc(link)}">
      <div class="share-qr"><img src="${esc(qr.image)}" alt="QR code for the volunteer link" width="220" height="220"><p class="form-note">Counters can scan this code to join without an account.</p></div>
      <p class="form-note">Anyone with this link can see and record tallies. Send it only to trusted volunteers. For another device, open Tallyline using a network-reachable address before copying this link.</p>
      <div class="modal-footer"><button class="button button-quiet" data-action="rotate-link">Replace volunteer link</button><button class="button button-primary" data-action="copy-link">Copy volunteer link</button></div>`, "INVITE YOUR TEAM");
  }

  async function activate(token, role, instance) {
    revision += 1;
    state = { view: "dashboard", token, role, instance, boxId: null, volunteer: "", undo: [], busy: false };
    closeModal();
    render();
  }

  async function followLink(value) {
    let url;
    try { url = new URL(value, location.href); } catch (error) { throw new Error("Enter a valid volunteer link."); }
    if (url.origin !== location.origin || url.pathname !== location.pathname) throw new Error("This link belongs to a different server. Open it directly instead.");
    const token = new URLSearchParams(url.hash.slice(1)).get("join");
    if (!token) throw new Error("This is not a valid volunteer link.");
    const instance = await api("/api/instance", undefined, token);
    history.replaceState(null, "", `${location.pathname}#join=${encodeURIComponent(token)}`);
    await activate(token, "volunteer", instance);
  }

  document.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (formBusy || pendingMutations) return;
    formBusy = true;
    const form = event.target;
    const submit = form.querySelector('button[type="submit"]');
    if (submit) submit.disabled = true;
    try {
      if (form.id === "create-form") {
        const selected = [...form.querySelectorAll(".preset-party:checked")].map((input) => ({ name: input.value, color: input.dataset.color }));
        const custom = [...form.querySelectorAll(".custom-party-row")].map((row) => ({ name: row.querySelector(".custom-party-name").value.trim(), color: row.querySelector(".color-input").value }));
        const result = await api("/api/instances", { name: form.querySelector("#instance-name").value.trim(), contest: form.querySelector("#contest-name").value.trim(), parties: [...selected, ...custom] }, "admin", null);
        history.replaceState(null, "", location.pathname);
        await loadAccountInstances();
        await activate("admin", "admin", result.instance);
        await shareModal();
        notice("Instance created.");
      } else if (form.id === "join-form") {
        await followLink(form.querySelector("#join-link").value.trim());
      } else if (form.id === "party-order-form") {
        const partyIds = [...form.querySelectorAll(".party-order-row")].map((row) => Number(row.dataset.partyId));
        const originalPartyIds = form.dataset.original.split(",").map(Number);
        revision += 1;
        const result = await api("/api/party-order", { partyIds, originalPartyIds });
        state.instance = result.instance;
        closeModal();
        render();
        notice("Party order saved.");
      } else if (form.id === "box-form") {
        if (tallyError) throw new Error("Review and dismiss the unconfirmed-tap warning before opening a box.");
        const volunteer = form.querySelector("#volunteer-name").value.trim();
        if (!volunteer) throw new Error("Enter your name.");
        revision += 1;
        const result = await api("/api/boxes", { number: form.querySelector("#box-number").value.trim(), district: form.querySelector("#box-district").value.trim() });
        state.instance = result.instance;
        state.volunteer = volunteer;
        state.boxId = result.boxId;
        tallyPartyOrder = result.instance.parties.map((party) => party.id);
        state.undo = [];
        tallyError = "";
        failedTaps = 0;
        render();
      }
    } catch (error) {
      showFormError(form, error);
    } finally {
      if (submit) submit.disabled = false;
      formBusy = false;
    }
  });

  document.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-action]");
    if (accountMenuOpen && !event.target.closest("#account-menu") && button?.dataset.action !== "toggle-account-menu") {
      accountMenuOpen = false;
      renderNav();
    }
    if (!button) return;
    event.preventDefault();
    const action = button.dataset.action;
    try {
      if (formBusy) {
        notice("Please wait for the request to finish.");
        return;
      }
      if (tallyError && ["home", "new-count", "open-join", "login", "settings", "select-instance", "dashboard", "change-box", "start-tally"].includes(action)) {
        notice("Review and dismiss the unconfirmed-tap warning before leaving.");
        return;
      }
      if (pendingMutations && !["vote", "undo", "finish-box", "reopen-box"].includes(action)) {
        notice("Please wait for pending tallies to save.");
        return;
      }
      if (action === "home") {
        state = { view: "home", token: null, role: null, instance: null, boxId: null, volunteer: "", undo: [], busy: false };
        history.replaceState(null, "", location.pathname);
        closeModal(); render();
      } else if (action === "toggle-account-menu") {
        accountMenuOpen = !accountMenuOpen;
        renderNav();
      } else if (action === "settings") {
        accountMenuOpen = false;
        state.view = "settings";
        closeModal(); render();
      } else if (action === "set-theme") {
        setTheme(button.dataset.theme);
      } else if (action === "manage-account") {
        if (!keycloak?.authenticated) throw new Error("Sign in to manage your account.");
        accountMenuOpen = false;
        const target = keycloakAppearanceUrl(keycloak.createAccountUrl({ redirectUri: `${location.origin}${location.pathname}` }));
        target.hash = new URLSearchParams({ tallyline_avatar: accountAvatarHash || "none" }).toString();
        window.location.assign(target.href);
      } else if (action === "new-count") {
        if (keycloak?.authenticated) createForm();
        else await signIn(true);
      }
      else if (action === "open-join") joinForm();
      else if (action === "login") await signIn();
      else if (action === "select-instance") {
        const instance = await api("/api/instance", undefined, "admin", button.dataset.id);
        history.replaceState(null, "", location.pathname);
        await activate("admin", "admin", instance);
      }
      else if (action === "party-order") partyOrderForm();
      else if (action === "close-modal") closeModal();
      else if (action === "add-party") document.querySelector("#custom-parties").insertAdjacentHTML("beforeend", `<div class="dynamic-row party-form-row custom-party-row"><input class="field-input custom-party-name" required maxlength="50" placeholder="Party or candidate name"><input class="color-input" type="color" aria-label="Party color" value="#a48fc7"><button class="remove-row" type="button" data-action="remove-party" aria-label="Remove party">×</button></div>`);
      else if (action === "remove-party") button.closest(".custom-party-row").remove();
      else if (action === "dashboard") { state.view = "dashboard"; state.boxId = null; state.undo = []; render(); }
      else if (action === "start-tally") { state.view = "tally"; state.boxId = null; state.undo = []; tallyError = ""; failedTaps = 0; render(); }
      else if (action === "change-box") { state.boxId = null; state.undo = []; render(); }
      else if (action === "dismiss-tally-error") { tallyError = ""; failedTaps = 0; render(); }
      else if (action === "choose-box") {
        document.querySelector("#box-number").value = button.dataset.number;
        document.querySelector("#box-number").focus();
      }
      else if (action === "share") await shareModal();
      else if (action === "copy-link") await copy(document.querySelector("#share-link").value);
      else if (action === "rotate-link") {
        if (!confirm("Replace the volunteer link? Everyone using the old link will lose access.")) return;
        await api("/api/rotate-link", {});
        await shareModal();
        notice("Volunteer link replaced.");
      } else if (action === "logout") {
        if (!keycloak?.authenticated) throw new Error("No admin account is signed in.");
        accountMenuOpen = false;
        sessionStorage.removeItem(ADMIN_SESSION_KEY);
        sessionStorage.removeItem("tallyline.createAfterLogin");
        await keycloak.logout({ redirectUri: `${location.origin}${location.pathname}` });
      } else if (action === "export") exportCsv();
      else if (action === "export-legacy") {
        download("tallyline-legacy-backup.json", localStorage.getItem(LEGACY_KEY), "application/json");
        notice("Legacy backup downloaded.");
      } else if (["vote", "undo", "finish-box", "reopen-box"].includes(action)) {
        if (action === "finish-box" && tallyError) {
          notice("Review and dismiss the unsaved-tap warning before finishing.");
          return;
        }
        if (finishingBox) {
          notice("The box is being marked counted. Wait for the result.");
          return;
        }
        if (action === "finish-box" && !confirm("Mark this box as counted for everyone? Check that all volunteers have finished and saved their taps. Only an admin can reopen it.")) return;
        if (action === "finish-box") finishingBox = true;
        const selectedId = Number(button.dataset.id);
        revision += 1;
        pendingMutations += 1;
        state.busy = true;
        mutationQueue = mutationQueue.then(async () => {
          try {
            let result;
            if (action === "vote") {
              result = await api("/api/votes", { boxId: state.boxId, partyId: selectedId, volunteer: state.volunteer });
              state.undo.push(result.voteId);
            } else if (action === "undo") {
              if (!state.undo.length) throw new Error("There is no tally to undo.");
              result = await api("/api/undo", { voteId: state.undo.at(-1) });
              state.undo.pop();
            } else if (action === "finish-box") {
              if (tallyError) throw new Error("Review and dismiss the unsaved-tap warning before finishing.");
              result = await api("/api/box-status", { boxId: state.boxId, completed: true });
              state.boxId = null;
              state.undo = [];
              tallyError = "";
              failedTaps = 0;
              notice("Box marked counted.");
            } else {
              result = await api("/api/box-status", { boxId: selectedId, completed: false });
              notice("Box reopened.");
            }
            state.instance = result.instance;
            const focusedParty = document.activeElement?.matches('[data-action="vote"]') ? document.activeElement.dataset.id : null;
            render();
            if (focusedParty) screen.querySelector(`[data-action="vote"][data-id="${focusedParty}"]`)?.focus({ preventScroll: true });
          } catch (error) {
            if (action === "vote") {
              failedTaps += 1;
              tallyError = `Could not confirm ${failedTaps} ${failedTaps === 1 ? "tap" : "taps"}: ${error.message} Check the shared total before retrying.`;
              const target = screen.querySelector(".tally-error");
              if (target) { target.querySelector("span").textContent = tallyError; target.hidden = false; }
            }
            notice(error.message);
          } finally {
            pendingMutations -= 1;
            state.busy = pendingMutations > 0;
            if (action === "finish-box") finishingBox = false;
          }
        });
      }
    } catch (error) { notice(error.message); }
  });

  document.addEventListener("input", (event) => {
    if (event.target.id !== "accent-color") return;
    try { setAccent(event.target.value); }
    catch (error) { notice(error.message); }
  });

  document.addEventListener("error", (event) => {
    if (!event.target.matches?.(".account-avatar-image")) return;
    gravatarUnavailable = true;
    renderNav();
  }, true);

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !accountMenuOpen) return;
    accountMenuOpen = false;
    renderNav();
    document.querySelector("#account-trigger").focus();
  });

  async function refresh() {
    if (!state.token || !state.instance || state.busy || formBusy || refreshing || modalRoot.children.length) return;
    const token = state.token;
    const requestRevision = revision;
    refreshing = true;
    try {
      const instance = await api("/api/instance");
      if (state.token !== token || state.busy || revision !== requestRevision) return;
      const changed = JSON.stringify(state.instance) !== JSON.stringify(instance);
      state.instance = instance;
      if (state.view === "dashboard" && changed) renderDashboard();
      else if (state.view === "tally" && state.boxId) {
        const box = instance.boxes.find((item) => item.id === state.boxId);
        if (!box || box.completed) { renderTally(); return; }
        for (const party of instance.parties) {
          const element = screen.querySelector(`[data-total="${party.id}"]`);
          if (element) element.textContent = number(box.totals[party.id] || 0);
        }
        const orderNotice = screen.querySelector("#order-notice");
        if (orderNotice) orderNotice.hidden = tallyPartyOrder.join(",") === instance.parties.map((party) => party.id).join(",");
        const total = screen.querySelector("#box-total");
        if (total) total.textContent = boxTotalLabel(box);
      }
    } catch (error) { notice(`Live update failed: ${error.message}`); }
    finally { refreshing = false; }
  }

  async function initialise() {
    render();
    const token = new URLSearchParams(location.hash.slice(1)).get("join");
    if (token) {
      try { await followLink(location.href); }
      catch (error) { notice(error.message); }
    }
    try {
      const config = await api("/api/config", undefined, null);
      const { default: Keycloak } = await import("/vendor/keycloak.js");
      keycloak = new Keycloak({ url: config.keycloakUrl, realm: config.realm, clientId: config.clientId });
      const restore = !token && sessionStorage.getItem(ADMIN_SESSION_KEY) === "1";
      await keycloak.init({ checkLoginIframe: false, responseMode: "query", pkceMethod: "S256",
        redirectUri: `${location.origin}${location.pathname}`,
        ...(restore ? {
          onLoad: "check-sso",
          silentCheckSsoRedirectUri: `${location.origin}/silent-check-sso.html`,
          silentCheckSsoFallback: false
        } : {}) });
      if (keycloak.authenticated) {
        await loadAccountInstances();
        await createGravatarUrl();
        if (sessionStorage.getItem("tallyline.createAfterLogin") === "1" && !token) {
          sessionStorage.removeItem("tallyline.createAfterLogin");
          createForm();
        }
      } else {
        sessionStorage.removeItem(ADMIN_SESSION_KEY);
      }
      if (state.view === "home") render();
      else renderNav();
    } catch (error) {
      console.error("Admin sign-in could not be initialised.", error);
      authError = "Admin sign-in is unavailable. Check the Keycloak configuration and connection.";
      keycloak = null;
      if (!token) sessionStorage.removeItem(ADMIN_SESSION_KEY);
      if (state.view === "home") render();
    }
    setInterval(refresh, 3000);
  }

  window.addEventListener("beforeunload", (event) => {
    if (pendingMutations || formBusy) {
      event.preventDefault();
      event.returnValue = "";
    }
  });

  initialise();
})();

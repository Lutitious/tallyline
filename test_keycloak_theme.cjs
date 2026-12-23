const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const script = fs.readFileSync(path.join(__dirname, "keycloak-theme/login/resources/js/tallyline.js"), "utf8");
const accountScript = fs.readFileSync(path.join(__dirname, "keycloak-theme/account/resources/js/tallyline-account.js"), "utf8")
  .replace(/^import "[^"]+";\s*/, "");

function runAppearance(search, saved = {}, systemDark = false) {
  const storage = new Map(Object.entries(saved));
  const classes = new Set();
  const properties = new Map();
  let classChanged;
  let mediaChanged;
  const media = {
    matches: systemDark,
    addEventListener(_type, callback) { mediaChanged = callback; }
  };
  const root = {
    dataset: {},
    style: {
      setProperty(name, value) { properties.set(name, value); },
      removeProperty(name) { properties.delete(name); }
    },
    classList: {
      contains(name) { return classes.has(name); },
      toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); }
    }
  };
  const localStorage = {
    getItem(key) { return storage.get(key) ?? null; },
    setItem(key, value) { storage.set(key, value); },
    removeItem(key) { storage.delete(key); }
  };
  vm.runInNewContext(script, {
    document: { documentElement: root, addEventListener() {} },
    location: { search },
    URLSearchParams,
    matchMedia() { return media; },
    localStorage,
    MutationObserver: class {
      constructor(callback) { classChanged = callback; }
      observe() {}
    },
    console
  });
  return { root, storage, classes, properties, media, classChanged, mediaChanged };
}

test("Keycloak uses and preserves Tallyline's explicit appearance", () => {
  const state = runAppearance("?tallyline_theme=latte&tallyline_accent=%2319a974", {
    "tallyline.theme": "frappe",
    "tallyline.accent": "#abcdef"
  }, true);
  assert.equal(state.root.dataset.tallylineTheme, "latte");
  assert.equal(state.properties.get("--accent"), "#19a974");
  assert.equal(state.classes.has("pf-v5-theme-dark"), false);
  assert.equal(state.storage.get("tallyline.accent"), "#19a974");
  state.classes.add("pf-v5-theme-dark");
  state.classChanged();
  assert.equal(state.classes.has("pf-v5-theme-dark"), false);
});

test("system theme follows browser changes and clears a previous accent", () => {
  const state = runAppearance("?tallyline_theme=system&tallyline_accent=default", {
    "tallyline.theme": "latte",
    "tallyline.accent": "#abcdef"
  });
  assert.equal(state.root.dataset.tallylineTheme, undefined);
  assert.equal(state.storage.has("tallyline.accent"), false);
  assert.equal(state.properties.has("--accent"), false);
  state.media.matches = true;
  state.mediaChanged();
  assert.equal(state.classes.has("pf-v5-theme-dark"), true);
});

test("invalid URL appearance values do not replace saved preferences", () => {
  const state = runAppearance("?tallyline_theme=frappe&tallyline_accent=invalid", {
    "tallyline.theme": "latte",
    "tallyline.accent": "#123456"
  }, true);
  assert.equal(state.root.dataset.tallylineTheme, "latte");
  assert.equal(state.properties.get("--accent"), "#123456");
  assert.equal(state.classes.has("pf-v5-theme-dark"), false);
});

function runAvatar(fragment, saved = {}, imageLoads = true, elements = {}) {
  const storage = new Map(Object.entries(saved));
  const properties = new Map();
  const root = {
    dataset: {},
    style: {
      setProperty(name, value) { properties.set(name, value); },
      removeProperty(name) { properties.delete(name); }
    }
  };
  let replacement;
  let requestedImage;
  let pageChanged;
  vm.runInNewContext(accountScript, {
    document: {
      documentElement: root,
      querySelector(selector) { return elements[selector] || null; },
      addEventListener() {}
    },
    location: { hash: fragment, href: `https://auth.example/account${fragment}` },
    history: { state: null, replaceState(_state, _title, url) { replacement = url; } },
    sessionStorage: {
      getItem(key) { return storage.get(key) ?? null; },
      setItem(key, value) { storage.set(key, value); },
      removeItem(key) { storage.delete(key); }
    },
    URL,
    URLSearchParams,
    Image: class {
      set src(value) {
        requestedImage = value;
        if (imageLoads) this.onload();
        else this.onerror();
      }
    },
    MutationObserver: class {
      constructor(callback) { pageChanged = callback; }
      observe() {}
    },
    console: { warn() {} }
  });
  return { root, storage, properties, replacement, requestedImage, pageChanged };
}

test("account avatar uses the supplied hash and removes it from the URL", () => {
  const hash = "a".repeat(64);
  const state = runAvatar(`#code=callback&state=abc&tallyline_avatar=${hash}`);
  assert.equal(state.root.dataset.tallylineAvatar, "true");
  assert.equal(state.requestedImage, `https://gravatar.com/avatar/${hash}?s=96&d=identicon`);
  assert.equal(state.storage.get("tallyline.gravatar"), hash);
  assert.equal(state.replacement, "https://auth.example/account#code=callback&state=abc");
});

test("unavailable Gravatar leaves Keycloak's default avatar visible", () => {
  const state = runAvatar(`#tallyline_avatar=${"a".repeat(64)}`, {}, false);
  assert.equal(state.root.dataset.tallylineAvatar, undefined);
  assert.equal(state.properties.has("--tallyline-avatar-image"), false);
});

test("an account without an email clears a previous tab avatar", () => {
  const state = runAvatar("#tallyline_avatar=none", { "tallyline.gravatar": "a".repeat(64) });
  assert.equal(state.storage.has("tallyline.gravatar"), false);
  assert.equal(state.requestedImage, undefined);
  assert.equal(state.root.dataset.tallylineAvatar, undefined);
});

test("the account logo uses Keycloak's return link after the header renders", () => {
  const elements = {};
  const state = runAvatar("", {}, true, elements);
  const attrs = new Map([["href", "/"]]);
  const logo = {
    getAttribute(name) { return attrs.get(name) || null; },
    setAttribute(name, value) { attrs.set(name, value); }
  };
  const returnLink = {
    getAttribute(name) { return name === "href" ? "https://tally.example/" : null; },
    hidden: false
  };
  elements["a.pf-v5-c-masthead__brand"] = logo;
  elements['[data-testid="referrer-link"]'] = returnLink;
  state.pageChanged();
  assert.equal(attrs.get("href"), "https://tally.example/");
  assert.equal(attrs.get("aria-label"), "Back to Tallyline");
  assert.equal(returnLink.hidden, true);
});

test("the account logo is unchanged without a Keycloak return link", () => {
  const attrs = new Map([["href", "/"]]);
  const logo = {
    getAttribute(name) { return attrs.get(name) || null; },
    setAttribute(name, value) { attrs.set(name, value); }
  };
  runAvatar("", {}, true, { "a.pf-v5-c-masthead__brand": logo });
  assert.equal(attrs.get("href"), "/");
  assert.equal(attrs.has("aria-label"), false);
});

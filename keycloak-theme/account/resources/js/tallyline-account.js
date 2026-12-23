import "../../../login/tallyline/js/tallyline.js";

const avatarKey = "tallyline.gravatar";
const root = document.documentElement;
const fragment = new URLSearchParams(location.hash.slice(1));
const suppliedHash = fragment.get("tallyline_avatar");
let avatarHash = "";
let lastEmail = "";

try {
  if (suppliedHash !== null) {
    if (/^[0-9a-f]{64}$/.test(suppliedHash)) sessionStorage.setItem(avatarKey, suppliedHash);
    else sessionStorage.removeItem(avatarKey);
    fragment.delete("tallyline_avatar");
    const url = new URL(location.href);
    url.hash = fragment.toString();
    history.replaceState(history.state, "", url.href);
  } else if (!(fragment.has("code") && fragment.has("state"))) {
    sessionStorage.removeItem(avatarKey);
  }
  avatarHash = sessionStorage.getItem(avatarKey) || "";
} catch (error) {
  console.warn("Could not store the account avatar for this tab.", error);
}

function showAvatar(hash) {
  avatarHash = hash;
  delete root.dataset.tallylineAvatar;
  root.style.removeProperty("--tallyline-avatar-image");
  if (!/^[0-9a-f]{64}$/.test(hash)) return;
  const url = `https://gravatar.com/avatar/${hash}?s=96&d=identicon`;
  const image = new Image();
  image.referrerPolicy = "no-referrer";
  image.onload = () => {
    if (avatarHash !== hash) return;
    root.style.setProperty("--tallyline-avatar-image", `url("${url}")`);
    root.dataset.tallylineAvatar = "true";
  };
  image.onerror = () => console.warn("Could not load the account Gravatar.");
  image.src = url;
}

async function updateFromEmail() {
  const field = document.querySelector('input[name="email"]');
  if (!field) return;
  const email = field.value.trim().toLowerCase();
  if (email === lastEmail) return;
  lastEmail = email;
  if (!email) {
    showAvatar("");
    return;
  }
  if (!globalThis.crypto?.subtle) return;
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email));
    if (email !== lastEmail) return;
    const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    showAvatar(hash);
  } catch (error) {
    console.warn("Could not create the account Gravatar URL.", error);
  }
}

function updateHomeLink() {
  const returnLink = document.querySelector('[data-testid="referrer-link"]');
  const logo = document.querySelector("a.pf-v5-c-masthead__brand");
  if (!returnLink || !logo) return;
  const href = returnLink.getAttribute("href");
  if (!href) return;
  if (logo.getAttribute("href") !== href) logo.setAttribute("href", href);
  logo.setAttribute("aria-label", "Back to Tallyline");
  returnLink.hidden = true;
}

function updateAccountPage() {
  updateHomeLink();
  updateFromEmail();
}

showAvatar(avatarHash);
new MutationObserver(updateAccountPage).observe(document.documentElement, { childList: true, subtree: true });
document.addEventListener("change", (event) => {
  if (event.target.matches?.('input[name="email"]')) updateFromEmail();
});
updateAccountPage();

import { ModdedElement } from "../helpers/apply_card_mod";
import { patch_element } from "../helpers/patch_function";
import { CardMod } from "../card-mod";

/*
Patch various icon elements to consider the following variables:
--card-mod-icon
--card-mod-icon-color
--card-mod-icon-dim
*/

const updateIcon = (el) => {
  const styles = window.getComputedStyle(el);

  const icon = styles.getPropertyValue("--card-mod-icon");
  if (icon) el.icon = icon.trim();

  const color = styles.getPropertyValue("--card-mod-icon-color");
  if (color) el.style.color = color;

  const filter = styles.getPropertyValue("--card-mod-icon-dim");
  if (filter === "none") el.style.filter = "none";
};

/*
Icons whose last bindCardMod() pass found no styled card-mod ancestor.

Previously every icon polled for late-arriving card-mod elements with a chain of
five setTimeouts (250/500/750/1000/1250 ms). That chain ran unconditionally --
even when ancestors had already been found -- and still gave up after 1250 ms.
On a busy dashboard it dominated the page's timer budget.

Instead we wait to be told: card-mod fires "card-mod-styles-available" on the
document whenever a card-mod element renders its styles, and we re-check pending
icons once per animation frame. Cheaper, and strictly more complete because
there is no deadline.
*/
/*
WeakRefs, not the elements themselves.

A module-level Set lives as long as the page, so holding icons strongly here
would make this collection a leak in its own right -- it would keep every icon
that never found a card-mod ancestor (and, through its shadow root, the
surrounding row) alive forever. Verified in a heap snapshot: with a strong Set
the retaining path for 1296 detached <ha-icon> elements led straight back to it.
*/
const pendingIcons: Set<WeakRef<any>> = new Set();
let retryScheduled = false;

const addPending = (el) => {
  for (const ref of pendingIcons) if (ref.deref() === el) return;
  pendingIcons.add(new WeakRef(el));
};

const dropPending = (el) => {
  for (const ref of [...pendingIcons]) {
    const target = ref.deref();
    if (target === undefined || target === el) pendingIcons.delete(ref);
  }
};

const scheduleRetry = () => {
  if (retryScheduled) return;
  retryScheduled = true;
  window.requestAnimationFrame(() => {
    retryScheduled = false;
    if (!pendingIcons.size) return;
    for (const ref of [...pendingIcons]) {
      const el = ref.deref();
      if (el === undefined || !el.isConnected) {
        pendingIcons.delete(ref);
        continue;
      }
      bindCardMod(el);
    }
  });
};

document.addEventListener("card-mod-styles-available", scheduleRetry);

const bindCardMod = async (el) => {
  // Find the most relevant card-mods in order to listen to change events so we can react quickly

  updateIcon(el);
  el._boundCardMod = el._boundCardMod ?? new Set();
  // One AbortController per icon so every listener can be torn down on
  // disconnect. Without it the listener closure keeps the icon -- and its whole
  // subtree -- reachable from the card-mod element forever.
  el._cardModAbort = el._cardModAbort ?? new AbortController();
  const newCardMods = await findParentCardMod(el);

  for (const cm of newCardMods) {
    if (el._boundCardMod.has(cm)) continue;

    cm.addEventListener(
      "card-mod-update",
      async () => {
        await cm.updateComplete;
        updateIcon(el);
      },
      { signal: el._cardModAbort.signal }
    );
    el._boundCardMod.add(cm);
  }

  // Nothing to bind to yet -- wait for a card-mod to announce itself.
  if (el._boundCardMod.size === 0) addPending(el);
  else dropPending(el);
};

const releaseIcon = (el) => {
  dropPending(el);
  el._cardModAbort?.abort();
  el._cardModAbort = undefined;
  el._boundCardMod?.clear();
};

@patch_element("ha-state-icon")
class HaStateIconPatch extends ModdedElement {
  updated(_orig, ...args) {
    _orig?.(...args);
    bindCardMod(this);
  }
  // Params optional: Lit's disconnectedCallback takes none, and patch_method
  // prepends the original as the first argument.
  disconnectedCallback(_orig?: any, ...args: any[]) {
    _orig?.(...args);
    releaseIcon(this);
  }
}

@patch_element("ha-icon")
class HaIconPatch extends ModdedElement {
  updated(_orig, ...args) {
    _orig?.(...args);
    bindCardMod(this);
  }
  // Params optional: Lit's disconnectedCallback takes none, and patch_method
  // prepends the original as the first argument.
  disconnectedCallback(_orig?: any, ...args: any[]) {
    _orig?.(...args);
    releaseIcon(this);
  }
}

@patch_element("ha-svg-icon")
class HaSvgIconPatch extends ModdedElement {
  updated(_orig, ...args) {
    _orig?.(...args);
    if ((this.parentNode as any)?.host?.localName === "ha-icon") return;
    bindCardMod(this);
  }
  // Params optional: Lit's disconnectedCallback takes none, and patch_method
  // prepends the original as the first argument.
  disconnectedCallback(_orig?: any, ...args: any[]) {
    _orig?.(...args);
    releaseIcon(this);
  }
}

function joinSet(dst: Set<any>, src: Set<any>) {
  for (const s of src) dst.add(s);
}

async function findParentCardMod(node: any, step = 0): Promise<Set<CardMod>> {
  let cardMods: Set<CardMod> = new Set();
  if (step == 10) return cardMods;
  if (!node) return cardMods;

  if (node.updateComplete) await node.updateComplete;

  if (node._cardMod) {
    for (const cm of node._cardMod) {
      if (cm.styles) cardMods.add(cm);
    }
  }

  if (node.parentElement)
    joinSet(cardMods, await findParentCardMod(node.parentElement, step + 1));
  else if (node.parentNode)
    joinSet(cardMods, await findParentCardMod(node.parentNode, step + 1));
  if ((node as any).host)
    joinSet(cardMods, await findParentCardMod((node as any).host, step + 1));
  return cardMods;
}

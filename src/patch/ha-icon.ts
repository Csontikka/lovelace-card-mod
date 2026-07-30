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
Every patched icon currently on the page.

Previously each icon polled for late-arriving card-mod elements with a chain of
five setTimeouts (250/500/750/1000/1250 ms). That chain ran unconditionally --
even when ancestors had already been found -- and still gave up after 1250 ms.
On a busy dashboard it dominated the page's timer budget.

Instead we wait to be told: card-mod fires "card-mod-styles-available" on the
document when a card-mod element first renders non-empty styles, and we re-check
the icons once per animation frame. No polling, and no deadline either.

NOTE: this must re-check EVERY icon, not just the ones that found no ancestor.
An icon can already be bound to a card-mod further up the tree while a nearer
one -- the row's own card_mod -- is still being created; entities rows and badges
build exactly that way. Only re-checking unbound icons made those cases silently
lose their styling, which the upstream test view (test/views/11_icons.yaml)
catches on badges, entities and picture-elements while glance still worked.

WeakRefs, not the elements themselves: a module-level Set lives as long as the
page, so holding icons strongly would make this collection a leak in its own
right. A heap snapshot confirmed that -- with a strong Set the retaining path of
1296 detached <ha-icon> elements led straight back here.
*/
const knownIcons: Set<WeakRef<any>> = new Set();
let retryScheduled = false;

/*
Membership is marked on the element itself, and the element holds its own
WeakRef, so adding and removing are O(1).

Scanning the Set instead (deref() on every entry) is quadratic: on a dashboard
that creates and drops icons continuously, every single icon update walked the
whole collection. A heap snapshot of such a page found 130806 WeakRefs still in
here, each one costing a deref() per icon update.
*/
const TRACK_MARK = "__cardModTracked";
// Dead refs are only dropped while re-checking, which is driven by an event
// that can go quiet for a long time. Sweep on growth as well, so a page that
// churns icons cannot accumulate them without bound.
const SWEEP_THRESHOLD = 2000;

const sweepDeadIcons = () => {
  for (const ref of [...knownIcons]) if (ref.deref() === undefined) knownIcons.delete(ref);
};

const trackIcon = (el) => {
  if (el[TRACK_MARK]) return;
  const ref = new WeakRef(el);
  el[TRACK_MARK] = ref;
  knownIcons.add(ref);
  if (knownIcons.size > SWEEP_THRESHOLD) sweepDeadIcons();
};

const untrackIcon = (el) => {
  const ref = el[TRACK_MARK];
  if (!ref) return;
  knownIcons.delete(ref);
  el[TRACK_MARK] = undefined;
};

const scheduleRetry = () => {
  if (retryScheduled) return;
  retryScheduled = true;
  window.requestAnimationFrame(() => {
    retryScheduled = false;
    if (!knownIcons.size) return;
    for (const ref of [...knownIcons]) {
      const el = ref.deref();
      if (el === undefined || !el.isConnected) {
        knownIcons.delete(ref);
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

  // Stay tracked either way: a nearer card-mod may still show up later.
  trackIcon(el);
};

const releaseIcon = (el) => {
  untrackIcon(el);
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

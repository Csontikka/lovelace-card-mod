import { hass } from "./hass";
import { BrowserID } from "./browser_id";
import { getPanelState } from "./panel";

type TemplateCallback = (value: string) => void;
// Entries created by an older build of a sibling card may still hold plain
// functions, so every read path must accept both shapes.
type CallbackEntry = TemplateCallback | WeakRef<TemplateCallback>;

function deref(entry: CallbackEntry): TemplateCallback | undefined {
  return typeof entry === "function" ? entry : entry?.deref();
}

function findEntry(
  cache: CachedTemplate,
  callback: TemplateCallback
): CallbackEntry | undefined {
  for (const e of cache.callbacks) if (deref(e) === callback) return e;
  return undefined;
}

interface CachedTemplate {
  template: string;
  variables: object;
  value: string;
  debug: boolean;
  /*
  Held WEAKLY -- this is the leak fix.

  A callback is `cardMod._style_rendered.bind(cardMod)`, so a strong reference
  here keeps the card-mod element -- and the whole detached row subtree behind
  it -- reachable from window.cardMod_template_cache for the lifetime of the
  page.

  Contract: the registering element MUST keep its own strong reference to the
  callback (CardMod._renderer does). That is what keeps updates flowing while
  the element lives; when it dies the callback dies with it and the entry
  retires itself.

  IMPORTANT: window.cardMod_template_cache is SHARED with sibling cards that
  ship their own copy of this helper (lovelace-template-entity-row,
  lovelace-auto-entities, lovelace-state-switch). All of them must use the
  WeakRef-aware read path, or their `callbacks.forEach((f) => f(result))` would
  throw on a WeakRef. deref() above tolerates both shapes so a mixed state
  degrades instead of breaking.
  */
  callbacks: Set<CallbackEntry>;
  unsubscribe: Promise<() => Promise<void>>;
  cooldownTimeoutID?: number;
  error?: RenderTemplateError;
}

interface RenderTemplateResult {
  result: string;
  listeners: any;
}

interface RenderTemplateError {
  error: string;
  level: "ERROR" | "WARNING";
}

(window as any).cardMod_template_cache =
  (window as any).cardMod_template_cache || {};

const cachedTemplates: Record<string, CachedTemplate> = (window as any)
  .cardMod_template_cache;

/*
Panel/view state is part of the cache key, and it changes on every navigation.
Including it unconditionally means the same template gets a fresh cache entry --
and a fresh live render_template subscription -- for every view the user visits.
Measured on a 5-view dashboard: 70 distinct templates produced 2626 cache
entries after 20 view switches.

Only pass it when the template can actually reference it.
*/
const USES_PANEL_STATE = /\b(panel|hash)\b/;

function scheduleCooldown(key: string, cache: CachedTemplate): void {
  if (cache.callbacks.size > 0) {
    if (cache.cooldownTimeoutID) {
      clearTimeout(cache.cooldownTimeoutID);
      cache.cooldownTimeoutID = undefined;
    }
    return;
  }
  if (cache.cooldownTimeoutID) return;
  if (cache.debug) {
    console.groupCollapsed(
      "CardMod: Template unbound and will be unsubscribed after cooldown"
    );
    console.log({ template: cache.template, variables: cache.variables });
    console.groupEnd();
  }
  cache.cooldownTimeoutID = window.setTimeout(unsubscribe_template, 20000, key);
}

function template_updated(
  key: string,
  result: RenderTemplateResult
): Promise<void> {
  const cache = cachedTemplates[key];
  if (!cache) {
    return;
  }
  if ("error" in result) {
    cache.error = result as unknown as RenderTemplateError;
    cache.value = "";
    if (cache.debug) {
      console.groupCollapsed(`CardMod: Template ${cache.error.level}`);
      console.log( {
        template: cache.template,
        variables: cache.variables,
        value: cache.value,
        error: cache.error
      });
      console.groupEnd();
    }
  } else {
    cache.value = result.result;
    if (cache.debug) {
      console.groupCollapsed("CardMod: Template updated");
      console.log( {
        template: cache.template,
        variables: cache.variables,
        value: cache.value,
        error: cache.error
      });
      console.groupEnd();
    }
  }
  for (const entry of [...cache.callbacks]) {
    const f = deref(entry);
    if (f === undefined) {
      // Owner was collected -- drop the dead entry.
      cache.callbacks.delete(entry);
      continue;
    }
    f(cache.value);
  }
  // Every consumer gone? Then this entry (and its subscription) can retire.
  scheduleCooldown(key, cache);
}

export function hasTemplate(str) {
  if (!str) return false;
  return String(str).includes("{%") || String(str).includes("{{");
}

export async function bind_template(
  callback: TemplateCallback,
  template: string,
  variables: object
): Promise<void> {
  const hs = await hass();
  const connection = hs.connection;

  const panelState = USES_PANEL_STATE.test(template)
    ? await getPanelState()
    : {};

  variables = {
    user: hs.user.name,
    browser: BrowserID(),
    ...panelState,
    ...variables,
  };

  const cacheKey = JSON.stringify([template, variables]);
  let cache = cachedTemplates[cacheKey];

  // Always detach this callback from every OTHER entry first. bind_template is
  // async and is not awaited by CardMod._connect(), so two binds for the same
  // element can interleave during navigation; the old code stopped at the first
  // match (`break`), which could leave the callback registered in a stale entry
  // that nothing would ever clean up.
  unbind_template(callback, cacheKey);

  if (!cache) {
    let debug = false;
    callback("");

    if (template.includes("card_mod.debug")) {
      debug = true;
      console.groupCollapsed("CardMod: Binding template");
      console.log( {
        template,
        variables
      });
      console.groupEnd();
    }

    cachedTemplates[cacheKey] = cache = {
      template,
      variables,
      value: "",
      callbacks: new Set([new WeakRef(callback)]),
      debug,
      unsubscribe: connection.subscribeMessage(
        (result: RenderTemplateResult) => template_updated(cacheKey, result),
        {
          type: "render_template",
          template,
          variables,
          report_errors: debug,
        }
      ),
    };
  } else {
    if (cache.debug) {
      console.groupCollapsed("CardMod: Reusing template");
      console.log( {
        template: cache.template,
        variables: cache.variables,
        value: cache.value,
        error: cache.error
      });
      console.groupEnd();
    }
    callback(cache.value);
    if (!findEntry(cache, callback)) cache.callbacks.add(new WeakRef(callback));
    if (cache.cooldownTimeoutID) {
      clearTimeout(cache.cooldownTimeoutID);
      cache.cooldownTimeoutID = undefined;
    }
  }
}

/*
Deliberately SYNCHRONOUS.

While this was `async`, callers did not await it, so it left a floating promise
whose continuation closure captured `callback` -- and a callback closes over the
card-mod element. That chain kept the element and its detached subtree reachable
past a forced GC (confirmed in a heap snapshot for 1320 rows). Everything here is
synchronous bookkeeping; the cooldown timer does the rest.
*/
export function unbind_template(
  callback: TemplateCallback,
  exceptKey?: string
): void {
  // CardMod._disconnect() calls this even when the element never bound a
  // template, and the sweep below is O(cache size).
  if (!callback) return;

  // No `break`: the same callback may legitimately sit in more than one entry
  // after interleaved binds, and leaving any behind is exactly the leak.
  for (const [key, cache] of Object.entries(cachedTemplates)) {
    if (key === exceptKey) continue;
    const entry = findEntry(cache, callback);
    if (entry === undefined) continue;
    cache.callbacks.delete(entry);
    scheduleCooldown(key, cache);
  }
}

async function unsubscribe_template(key: string) {
  const cache = cachedTemplates[key];
  if (!cache) return;
  if (cache.cooldownTimeoutID) {
    clearTimeout(cache.cooldownTimeoutID);
  }
  // A consumer may have re-bound during the cooldown.
  if (cache.callbacks.size > 0) {
    cache.cooldownTimeoutID = undefined;
    return;
  }
  if (cache.debug) {
    console.groupCollapsed("CardMod: Unsubscribing template after cooldown");
    console.log( {
      template: cache.template,
      variables: cache.variables
    });
    console.groupEnd();
  }
  delete cachedTemplates[key];
  await (
    await cache.unsubscribe
  )();
}

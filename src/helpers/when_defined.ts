/*
Bounded wait for a custom element definition.

customElements.whenDefined() for a name that never gets registered stays pending
for the lifetime of the page, and its reaction list captures the awaiting async
scope -- which holds the element being processed. That element and its subtree
can then never be collected. It happens with a mistyped card type, or a card
uninstalled while dashboards still reference it.

Waiting with a deadline keeps the behaviour for elements that merely load late,
while releasing the element if the definition never arrives. The waiter closure
captures only its own resolve function and timer.

Kept in its own module on purpose: apply_card_mod.ts imports card-mod.ts, which
imports selecttree.ts, so putting this in selecttree.ts created an import cycle
in which the function was still undefined when apply_card_mod first called it.
*/

const DEFINITION_TIMEOUT = 5000;

export async function whenDefinedOrTimeout(
  name: string,
  timeout = DEFINITION_TIMEOUT
): Promise<void> {
  if (customElements.get(name)) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(finish, timeout);
    customElements.whenDefined(name).then(finish);
  });
}

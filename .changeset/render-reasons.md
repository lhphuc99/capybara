---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/core": minor
"@capybara-devtools/web": minor
"@capybara-devtools/ui": minor
"@capybara-devtools/desktop": minor
---

The Performance tab says why React rendered a component again. For up to 50 updates of each component in a commit, the web SDK compares it with its render before: the same props (a component above it rendered), props that changed and how (a new function, a new object, new child elements, a new value), its own state or a store it reads, or a context it reads. The Renders view shows the main reason beside each component, as `parent rendered` or `onSelect: new function`, and a component's detail shows how often each reason came up and which props changed. The advice for a component that renders many times in one interaction now follows from what happened: wrap it in memo when its props were the same, make functions and objects once when they were new each time, pass each row only what it shows when a value really changed, select less from a store, or split a context; a component that mounted that many times is told to render fewer rows instead, as memo cannot help a mount. `get_performance` says the same. Props are compared by identity, never read, so a tracking proxy such as a Valtio snapshot sees nothing of it. Checked with React 18 and 19 development builds. A component in `memo()` with a compare function is no longer counted twice.

---
"capybara-devtools": minor
"@capybara-devtools/react-native": minor
"@capybara-devtools/core": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/ui": minor
"@capybara-devtools/desktop": minor
---

The Performance tab works for React Native and Flutter apps.

**React Native**, with the SDK or through Metro without it: how long presses take, from the touch to the views being mounted, with the handler behind each and its line; what kept the JavaScript thread for more than 50 ms; marks and measures; memory while you watch. With the SDK also how the app started, and React render times with why each component rendered. Through Metro's debugger it records CPU profiles and heap snapshots, read in Capybara as a page's are.

**Flutter**, through the Dart VM service or with `capybara_devtools` 0.1.1: each frame that took longer than your display gives one, with its build and raster times, the frame rate while the app moves, memory, and CPU profiles with your functions at their line in `lib/`.

`capybara mcp`: `get_performance` and `record_performance` read and record apps too, and `get_heap_summary` reads the heap of a React Native app.

An XHR in React Native shows its steps in the Network tab, where React Native times them (checked with 0.86).
